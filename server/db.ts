import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EXAMPLE, exampleStory } from './example.ts';
import type { Language } from './language.ts';
import { newRecoveryCode, normaliseRecoveryCode } from './recovery.ts';

// A book's cards told as one connected story; each beat names the cards it draws on, by id.
export type Story = { title: string; beats: { text: string; cards: string[] }[]; next: string };
export type Question = { q: string; options: string[]; answer: number; why: string };
export type Turn = { q: string; a: string; language: Language };
export type Card = { id: string; page: string; passage: string; takeaway: string; tags: string[]; note: string; thumb: string; ts: number; turns: Turn[]; folded: boolean };
export type Format = 'physical' | 'digital';
export type Bookmark = { page: string; chapter: string; ts: number };
// The book on one page, written from its cards: a core line, a short passage whose sentences name the cards they draw on, things to remember and one thing to try.
export type SummaryPage = { line: string; passage: { text: string; cards: string[] }[]; remember: string[]; try: string };
export type Summary = { language: Language; focus: string } & SummaryPage;
export type Book = {
  id: string; title: string; author: string; example: boolean; format: Format; finished: boolean; bookmark: Bookmark | null; cards: Card[];
  // Why the reader chose the book, in their own words; steers cards, stories, quizzes and summaries.
  reason: string;
  story: Story | null; storyLanguage: Language | null; quiz: Question[] | null; summary: Summary | null; summaryCurrent: boolean; stats: { right: number; wrong: number };
};
export type User = { id: string; language: Language };
export type EventKind = 'card_added' | 'card_opened' | 'question_asked' | 'answer_played' | 'collage_opened' | 'bookmarked' | 'story_built' | 'story_played' | 'quiz_built' | 'quiz_right' | 'quiz_wrong' | 'summary_built' | 'summary_played' | 'book_added' | 'reason_set' | 'finished_set' | 'recall_right' | 'recall_wrong' | 'card_folded' | 'card_unfolded';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, language TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, author TEXT NOT NULL,
  example INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
  story TEXT, story_language TEXT, quiz TEXT, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS books_user ON books(user_id);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id), page TEXT NOT NULL, passage TEXT NOT NULL,
  takeaway TEXT NOT NULL, tags TEXT NOT NULL, note TEXT NOT NULL, thumb TEXT NOT NULL, photo BLOB, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS cards_book ON cards(book_id);
-- Retention evidence: kept when the card is deleted, so no foreign keys.
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, book_id TEXT, card_id TEXT, detail TEXT, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_book ON events(book_id, kind);
-- What the app has learned about a reader. The reader can see and delete every line.
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), fact TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memories_user ON memories(user_id);
CREATE TABLE IF NOT EXISTS audio (owner TEXT NOT NULL, hash TEXT NOT NULL, mp3 BLOB NOT NULL, PRIMARY KEY (owner, hash));
-- One row per signed-in browser, so a reader can use the same shelf on several devices.
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), ts INTEGER NOT NULL);
`;

// Columns added after the first release of the tables above.
const COLUMNS: [table: string, column: string, type: string][] = [
  ['books', 'format', "TEXT NOT NULL DEFAULT 'physical'"],
  ['books', 'finished', 'INTEGER NOT NULL DEFAULT 0'],
  ['books', 'bookmark', 'TEXT'],
  ['cards', 'turns', "TEXT NOT NULL DEFAULT '[]'"],
  ['cards', 'page_text', "TEXT NOT NULL DEFAULT ''"],
  ['cards', 'format', "TEXT NOT NULL DEFAULT 'physical'"],
  ['users', 'recovery_hash', 'TEXT'],
  ['books', 'summary', 'TEXT'],
  ['books', 'summary_rev', 'INTEGER'],
  ['books', 'reason', "TEXT NOT NULL DEFAULT ''"],
  ['cards', 'folded', 'INTEGER NOT NULL DEFAULT 0'],
];

export const UNSORTED = 'Unsorted pages';
const MAX_MEMORIES = 40;

// A stored story without beats is a slide list, which the journey view cannot show, so it counts as no story.
const asStory = (raw: string | null): Story | null => {
  const s = raw ? JSON.parse(raw) : null;
  return s && Array.isArray(s.beats) ? s : null;
};

// A stored summary made of sections has no core line, which the one-page view cannot show, so it counts as no summary.
const asSummary = (raw: string | null): Summary | null => {
  const s = raw ? JSON.parse(raw) : null;
  return s && typeof s.line === 'string' && Array.isArray(s.passage) ? s : null;
};

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export type Store = ReturnType<typeof openStore>;

export function openStore(file: string) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const hadSessions = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
  db.exec(SCHEMA);
  for (const [table, column, type] of COLUMNS) {
    const has = (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).some((c) => c.name === column);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_recovery ON users(recovery_hash)');
  // Readers created before sessions existed keep their first browser's cookie. Runs once, so a revoked session stays revoked.
  if (!hadSessions) db.exec('INSERT OR IGNORE INTO sessions (token_hash, user_id, ts) SELECT token_hash, id, ts FROM users');

  // An example book holding a slide list gets the journey story, naming that reader's copy of the cards.
  for (const b of db.prepare("SELECT id FROM books WHERE example = 1 AND story LIKE '[%'").all() as { id: string }[]) {
    const ids = (db.prepare('SELECT id FROM cards WHERE book_id = ? ORDER BY ts DESC, rowid DESC').all(b.id) as { id: string }[]).map((c) => c.id);
    db.prepare('UPDATE books SET story = ? WHERE id = ?').run(JSON.stringify(exampleStory(ids)), b.id);
  }

  const transaction = <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A): R => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn(...a);
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const toBook = (b: any): Book => {
    const cards = db.prepare('SELECT id, page, passage, takeaway, tags, note, thumb, ts, turns, folded FROM cards WHERE book_id = ? ORDER BY ts DESC, rowid DESC').all(b.id) as any[];
    const n = db.prepare("SELECT kind, COUNT(*) AS n FROM events WHERE book_id = ? AND kind IN ('quiz_right','quiz_wrong') GROUP BY kind").all(b.id) as any[];
    const count = (k: string) => n.find((r) => r.kind === k)?.n ?? 0;
    return {
      id: b.id, title: b.title, author: b.author, example: !!b.example,
      format: b.format, finished: !!b.finished, bookmark: b.bookmark && JSON.parse(b.bookmark), reason: b.reason,
      cards: cards.map((c) => ({ ...c, tags: JSON.parse(c.tags), turns: JSON.parse(c.turns), folded: !!c.folded })),
      story: asStory(b.story), storyLanguage: b.story_language, quiz: b.quiz && JSON.parse(b.quiz),
      summary: asSummary(b.summary), summaryCurrent: b.summary_rev === b.rev,
      stats: { right: count('quiz_right'), wrong: count('quiz_wrong') },
    };
  };
  const insertBook = db.prepare('INSERT INTO books (id, user_id, title, author, example, story, story_language, quiz, ts) VALUES (?,?,?,?,?,?,?,?,?)');
  const insertCard = db.prepare('INSERT INTO cards (id, book_id, page, passage, takeaway, tags, note, thumb, photo, ts) VALUES (?,?,?,?,?,?,?,?,?,?)');
  // A story or quiz describes a fixed set of cards, so any card change discards both.
  const cardsChanged = (bookId: string) =>
    db.prepare('UPDATE books SET rev = rev + 1, story = NULL, story_language = NULL, quiz = NULL WHERE id = ?').run(bookId);
  const book = (userId: string, id: string) => {
    const b = db.prepare('SELECT * FROM books WHERE id = ? AND user_id = ?').get(id, userId);
    return b ? toBook(b) : null;
  };
  const sameTitle = (userId: string, title: string) => {
    const key = title.trim().toLowerCase();
    return (db.prepare('SELECT * FROM books WHERE user_id = ? AND example = 0').all(userId) as any[]).find((b) => b.title.toLowerCase() === key);
  };

  const findOrCreate = (userId: string, title: string, author = '', format: Format = 'physical'): string => {
    const found = sameTitle(userId, title);
    if (found) {
      if (!found.author && author) db.prepare('UPDATE books SET author = ? WHERE id = ?').run(author, found.id);
      return found.id;
    }
    const id = randomUUID();
    insertBook.run(id, userId, title.trim(), author, 0, null, null, null, Date.now());
    db.prepare('UPDATE books SET format = ? WHERE id = ?').run(format, id);
    return id;
  };

  return {
    close: () => db.close(),

    createUser: transaction((): { user: User; token: string } => {
      const token = randomBytes(32).toString('base64url');
      const user: User = { id: randomUUID(), language: 'en-IN' };
      const now = Date.now();
      db.prepare('INSERT INTO users (id, token_hash, language, ts) VALUES (?,?,?,?)').run(user.id, sha(token), user.language, now);
      db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), user.id, now);
      const id = randomUUID();
      const cardIds = EXAMPLE.cards.map(() => randomUUID());
      insertBook.run(id, user.id, EXAMPLE.title, EXAMPLE.author, 1, JSON.stringify(exampleStory(cardIds)), 'en-IN', JSON.stringify(EXAMPLE.quiz), now);
      EXAMPLE.cards.forEach((c, i) => insertCard.run(cardIds[i], id, c.page, c.passage, c.takeaway, JSON.stringify(c.tags), '', '', null, now - i));
      return { user, token };
    }),
    userByToken: (token: string) =>
      db.prepare('SELECT u.id, u.language FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').get(sha(token)) as User | undefined,
    hasRecoveryCode: (userId: string) => !!(db.prepare('SELECT recovery_hash FROM users WHERE id = ?').get(userId) as { recovery_hash: string | null }).recovery_hash,
    // Only the hash is kept, so each call replaces the reader's previous code. Every other browser is signed out,
    // so a leaked key stops giving access once the reader makes a new one.
    newRecoveryCode: transaction((userId: string, currentToken: string) => {
      const code = newRecoveryCode();
      db.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?').run(sha(code), userId);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, sha(currentToken));
      return code;
    }),
    // Signs a new browser in to the shelf the code belongs to; other browsers stay signed in.
    restore: (input: string): { user: User; token: string } | null => {
      const code = normaliseRecoveryCode(input);
      const user = code && db.prepare('SELECT id, language FROM users WHERE recovery_hash = ?').get(sha(code)) as User | undefined;
      if (!user) return null;
      const token = randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), user.id, Date.now());
      return { user: { id: user.id, language: user.language }, token };
    },
    setLanguage: (userId: string, l: Language) => void db.prepare('UPDATE users SET language = ? WHERE id = ?').run(l, userId),

    books: (userId: string) => (db.prepare('SELECT * FROM books WHERE user_id = ? ORDER BY example, ts DESC').all(userId) as any[]).map(toBook),
    book,
    rev: (bookId: string) => (db.prepare('SELECT rev FROM books WHERE id = ?').get(bookId) as { rev: number }).rev,

    renameBook(userId: string, id: string, title: string): 'ok' | 'taken' | 'missing' {
      const other = sameTitle(userId, title);
      if (other && other.id !== id) return 'taken';
      const old = db.prepare('SELECT title FROM books WHERE id = ? AND user_id = ? AND example = 0').get(id, userId) as { title: string } | undefined;
      if (!old) return 'missing';
      if (old.title !== title.trim()) {
        db.prepare('UPDATE books SET title = ? WHERE id = ?').run(title.trim(), id);
        cardsChanged(id); // stories and quizzes are written using the title
      }
      return 'ok';
    },

    addBook: transaction((userId: string, title: string, author: string, format: Format) => book(userId, findOrCreate(userId, title, author, format))!),
    setFinished: (bookId: string, finished: boolean) => void db.prepare('UPDATE books SET finished = ? WHERE id = ?').run(finished ? 1 : 0, bookId),
    setReason: (bookId: string, reason: string) => void db.prepare('UPDATE books SET reason = ? WHERE id = ?').run(reason, bookId),
    setBookmark: transaction((userId: string, title: string, mark: Omit<Bookmark, 'ts'>) => {
      const id = findOrCreate(userId, title);
      db.prepare('UPDATE books SET bookmark = ? WHERE id = ?').run(JSON.stringify({ ...mark, ts: Date.now() }), id);
      return book(userId, id)!;
    }),

    addCard: transaction((userId: string, title: string, author: string, c: Omit<Card, 'id' | 'ts' | 'folded'> & { photo: Buffer | null; pageText: string }, format: Format = 'physical') => {
      const bookId = findOrCreate(userId, title, author, format);
      const id = randomUUID();
      insertCard.run(id, bookId, c.page, c.passage, c.takeaway, JSON.stringify(c.tags), c.note, c.thumb, c.photo, Date.now());
      db.prepare('UPDATE cards SET turns = ?, page_text = ?, format = ? WHERE id = ?').run(JSON.stringify(c.turns), c.pageText, format, id);
      cardsChanged(bookId);
      return { cardId: id, book: book(userId, bookId)! };
    }),
    pageText: (cardId: string) => (db.prepare('SELECT page_text FROM cards WHERE id = ?').get(cardId) as { page_text: string }).page_text,
    addTurn: transaction((bookId: string, cardId: string, turn: Turn) => {
      const row = db.prepare('SELECT turns FROM cards WHERE id = ?').get(cardId) as { turns: string } | undefined;
      if (!row) return false;
      db.prepare('UPDATE cards SET turns = ? WHERE id = ?').run(JSON.stringify([...JSON.parse(row.turns), turn]), cardId);
      cardsChanged(bookId);
      return true;
    }),
    moveCard: transaction((userId: string, cardId: string, fromBook: string, title: string) => {
      // Unsorted pages can hold both kinds, so there the page itself decides.
      const { format } = db.prepare('SELECT CASE WHEN b.title = ? THEN c.format ELSE b.format END AS format FROM cards c JOIN books b ON b.id = c.book_id WHERE c.id = ?').get(UNSORTED, cardId) as { format: Format };
      const to = findOrCreate(userId, title, '', format);
      if (to !== fromBook) {
        // Cards made from the same photo belong to the same book.
        db.prepare('UPDATE cards SET book_id = ? WHERE id = ? OR (book_id = ? AND photo = (SELECT photo FROM cards WHERE id = ?))').run(to, cardId, fromBook, cardId);
        cardsChanged(fromBook);
        cardsChanged(to);
        // The holding book has no purpose once it is empty.
        db.prepare('DELETE FROM books WHERE id = ? AND title = ? AND NOT EXISTS (SELECT 1 FROM cards WHERE book_id = books.id)').run(fromBook, UNSORTED);
      }
      return to;
    }),

    memories: (userId: string) => db.prepare('SELECT id, fact FROM memories WHERE user_id = ? ORDER BY ts DESC, rowid DESC').all(userId) as { id: string; fact: string }[],
    remember: transaction((userId: string, facts: string[]) => {
      const known = new Set((db.prepare('SELECT fact FROM memories WHERE user_id = ?').all(userId) as any[]).map((m) => m.fact.toLowerCase()));
      for (const f of facts) {
        const fact = f.trim();
        if (!fact || known.has(fact.toLowerCase())) continue;
        known.add(fact.toLowerCase());
        db.prepare('INSERT INTO memories VALUES (?,?,?,?)').run(randomUUID(), userId, fact, Date.now());
      }
      db.prepare('DELETE FROM memories WHERE user_id = ? AND id NOT IN (SELECT id FROM memories WHERE user_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?)').run(userId, userId, MAX_MEMORIES);
    }),
    forget: (userId: string, id: string) => db.prepare('DELETE FROM memories WHERE id = ? AND user_id = ?').run(id, userId).changes > 0,

    cardBook: (userId: string, cardId: string) =>
      (db.prepare('SELECT b.id FROM cards c JOIN books b ON b.id = c.book_id WHERE c.id = ? AND b.user_id = ?').get(cardId, userId) as { id: string } | undefined)?.id,
    deleteCard: transaction((bookId: string, cardId: string) => {
      db.prepare('DELETE FROM cards WHERE id = ? AND book_id = ?').run(cardId, bookId);
      cardsChanged(bookId);
    }),
    // A dog-ear marks a card to come back to; it is not content, so stories and summaries stay current.
    foldCard: (cardId: string, folded: boolean) => void db.prepare('UPDATE cards SET folded = ? WHERE id = ?').run(folded ? 1 : 0, cardId),
    photo: (cardId: string) => (db.prepare('SELECT photo FROM cards WHERE id = ?').get(cardId) as { photo: Uint8Array | null } | undefined)?.photo ?? null,

    // Both return false when cards changed after `rev` was read, so the result no longer matches them.
    saveStory: (bookId: string, rev: number, s: Story, l: Language) =>
      db.prepare('UPDATE books SET story = ?, story_language = ? WHERE id = ? AND rev = ?').run(JSON.stringify(s), l, bookId, rev).changes > 0,
    // Kept when cards change afterwards (summaryCurrent then says it misses newer cards); never replaces one from newer cards.
    saveSummary: (bookId: string, rev: number, s: Summary) => void db.prepare('UPDATE books SET summary = ?, summary_rev = ? WHERE id = ? AND (summary_rev IS NULL OR summary_rev <= ?)').run(JSON.stringify(s), rev, bookId, rev),
    saveQuiz: (bookId: string, rev: number, q: Question[]) =>
      db.prepare('UPDATE books SET quiz = ? WHERE id = ? AND rev = ?').run(JSON.stringify(q), bookId, rev).changes > 0,

    audio: (owner: string, key: string) => (db.prepare('SELECT mp3 FROM audio WHERE owner = ? AND hash = ?').get(owner, sha(key)) as { mp3: Uint8Array } | undefined)?.mp3,
    saveAudio: (owner: string, key: string, mp3: Uint8Array) => void db.prepare('INSERT OR REPLACE INTO audio VALUES (?,?,?)').run(owner, sha(key), mp3),

    log: (userId: string, kind: EventKind, bookId: string, cardId: string | null = null, detail: string | null = null) =>
      void db.prepare('INSERT INTO events (user_id, kind, book_id, card_id, detail, ts) VALUES (?,?,?,?,?,?)').run(userId, kind, bookId, cardId, detail, Date.now()),
  };
}
