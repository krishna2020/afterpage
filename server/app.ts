import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { answerMore, answerPage, learnFrom, makeCard, makeQuiz, makeStory, makeSummary, matchBook, type PageReader, type Reader, readIntent, readMarks, readPage, recapCards, usableMarks } from './ai.ts';
import type { CardFields } from './card.ts';
import { type Book, type Store, type Story, type Summary, UNSORTED, type User } from './db.ts';
import { isLanguage, type Language, LANGUAGES } from './language.ts';
import { normalisePhoto, thumbnail } from './photo.ts';
import { isPromptKey, PROMPTS } from './prompts.ts';
import { FatalError, speak, transcribe } from './sarvam.ts';
import { matchTitle } from './titles.ts';

type Env = { Variables: { user: User } };

const spoken = (s: { title: string; body: string }) => `${s.title.replace(/[.?!।]+$/, '')}. ${s.body}`;
// One clip per beat, the title read before the first, then the closing line.
// One clip each for the core line, the passage, the things to remember and the thing to try, in the order they are shown.
const summaryLines = (s: Summary) => [s.line, s.passage.map((p) => p.text).join(' '), s.remember.join('. '), s.try].filter(Boolean);
const storyLines = (s: Story) => [...s.beats.map((b, i) => (i ? b.text : spoken({ title: s.title, body: b.text }))), ...(s.next ? [s.next] : [])];

const fail = (status: 400 | 401 | 404 | 409 | 422, message: string) => new HTTPException(status, { message });

export function createApp(store: Store, reader: PageReader, { autoStory = true } = {}) {
  const app = new Hono<Env>();

  // One build per version of a book's cards; a request made meanwhile waits for the same one.
  const building = new Map<string, Promise<boolean>>();
  const buildStory = (user: User, b: Book): Promise<boolean> => {
    const rev = store.rev(b.id);
    const key = `${b.id}:${rev}:${user.language}`;
    let p = building.get(key);
    if (!p) {
      p = makeStory(b, user.language).then((story) => {
        const saved = store.saveStory(b.id, rev, story, user.language);
        if (saved) store.log(user.id, 'story_built', b.id);
        return saved;
      }).finally(() => building.delete(key));
      building.set(key, p);
    }
    return p;
  };
  const buildInBackground = (user: User, b: Book) => {
    if (autoStory && b.cards.length >= 2) buildStory(user, b).catch((e) => console.warn('Background story failed:', e.message));
  };
  const readerOf = (user: User): Reader => ({ memories: store.memories(user.id).map((m) => m.fact), books: store.books(user.id) });
  // Best effort: a failure here must not lose the reader's card or answer.
  const learn = (known: string[], said: string) => learnFrom(said, known).catch((e) => { console.warn('Learning failed:', e.message); return []; });
  const narrate = async (owner: string, text: string, language: Language) => {
    const { speaker } = LANGUAGES[language];
    const key = `${speaker}\n${text}`;
    let mp3: Uint8Array | undefined = store.audio(owner, key);
    if (!mp3) {
      mp3 = (await speak(text, { language, speaker, codec: 'mp3' })).audio;
      store.saveAudio(owner, key, mp3);
    }
    return new Uint8Array(mp3);
  };

  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
    console.error(e);
    if (e instanceof FatalError) return c.json({ error: 'Sarvam refused the request. Check the API key and credit on the server.' }, 502);
    return c.json({ error: 'That did not work. Try again in a moment.' }, 502);
  });

  app.use('/api/*', bodyLimit({ maxSize: 12 * 1024 * 1024, onError: (c) => c.json({ error: 'That file is too large.' }, 413) }));

  // A cross-site form cannot send a JSON content type, so requiring it blocks forged requests without a CSRF token.
  const requireJSON = (c: Context) => { if (!c.req.header('content-type')?.startsWith('application/json')) throw fail(400, 'Invalid request.'); };

  const signIn = (c: Context, token: string) => setCookie(c, 'reader', token, {
    httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 365 * 24 * 3600,
    secure: c.req.header('x-forwarded-proto') === 'https',
  });

  // Registered before the reader middleware: a browser with no cookie, or another shelf's, uses it to sign in.
  app.post('/api/restore', async (c) => {
    requireJSON(c); // needs no cookie, so SameSite does not protect it
    const { code } = await c.req.json<any>().catch(() => ({}));
    const restored = typeof code === 'string' ? store.restore(code) : null;
    if (!restored) throw fail(404, 'That key does not match any shelf. Check it and try again.');
    signIn(c, restored.token);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true });
  });

  app.use('/api/*', async (c, next) => {
    const token = getCookie(c, 'reader');
    let user = token ? store.userByToken(token) : undefined;
    if (!user) {
      if (c.req.path !== '/api/state') throw fail(401, 'Reload the page to continue.');
      const created = store.createUser();
      user = created.user;
      signIn(c, created.token);
    }
    c.set('user', user);
    await next();
    c.header('Cache-Control', 'private, no-store');
  });

  const ownBook = (c: Context<Env>): Book => {
    const b = store.book(c.get('user').id, c.req.param('id')!);
    if (!b) throw fail(404, 'That book was not found.');
    return b;
  };
  const ownCard = (c: Context<Env>) => {
    const cardId = c.req.param('id')!;
    const bookId = store.cardBook(c.get('user').id, cardId);
    if (!bookId) throw fail(404, 'That card was not found.');
    return { cardId, bookId };
  };
  const json = (c: Context<Env>) => c.req.json<any>().catch(() => { throw fail(400, 'Invalid request.'); });

  app.get('/api/state', (c) => {
    const user = c.get('user');
    return c.json({
      language: user.language,
      languages: Object.entries(LANGUAGES).map(([code, l]) => ({ code, name: l.name })),
      books: store.books(user.id),
      memories: store.memories(user.id),
      hasKey: store.hasRecoveryCode(user.id),
      prompts: PROMPTS,
    });
  });

  app.post('/api/key', (c) => {
    requireJSON(c); // revokes the reader's other sessions
    return c.json({ code: store.newRecoveryCode(c.get('user').id, getCookie(c, 'reader')!) });
  });

  app.put('/api/settings', async (c) => {
    const { language } = await json(c);
    if (!isLanguage(language)) throw fail(400, 'That language is not available.');
    store.setLanguage(c.get('user').id, language);
    return c.json({ language });
  });

  // Everything the reader says or snaps comes here; what they said decides what happens.
  app.post('/api/talk', async (c) => {
    const user = c.get('user');
    const form = await c.req.parseBody();
    const field = (k: string, max: number) => (typeof form[k] === 'string' ? form[k].trim().slice(0, max) : '');
    const text = field('text', 1000);
    const title = field('title', 80);
    const format = field('format', 10) === 'digital' ? 'digital' : 'physical';
    const file = form.photo instanceof File && form.photo.size ? form.photo : null;
    if (!file && !text) throw fail(400, 'Add a photo of the page, or say something first.');
    let photo: Buffer | null = null;
    if (file) {
      photo = await normalisePhoto(new Uint8Array(await file.arrayBuffer())).catch(() => {
        throw fail(400, 'That image could not be read. Try a JPEG or PNG photo.');
      });
    }
    const shelf = readerOf(user);
    const titles = shelf.books.filter((b) => !b.example).map((b) => b.title);
    const [said, page, found] = await Promise.all([
      text ? readIntent(text, titles) : null,
      readPage(photo, reader),
      // Best effort: without marks the app picks the key idea itself.
      photo ? readMarks(photo).catch((e) => { console.warn('Reading marks failed:', e.message); return []; }) : [],
    ]);

    if (said?.intent === 'bookmark' && !photo) {
      const bookTitle = said.book_title || title;
      if (!bookTitle) throw fail(422, 'Which book is that for? Say its name, or pick it first.');
      const known = shelf.books.find((b) => !b.example && b.title.toLowerCase() === bookTitle.toLowerCase());
      const pageNumber = said.page || (said.chapter ? '' : known?.cards.find((k) => /^\d+$/.test(k.page))?.page ?? '');
      if (!pageNumber && !said.chapter) throw fail(422, 'Which page or chapter should I mark?');
      const book = store.setBookmark(user.id, bookTitle, { page: pageNumber, chapter: said.chapter });
      store.log(user.id, 'bookmarked', book.id);
      return c.json({ kind: 'bookmark', book });
    }

    if ('error' in page) throw fail(422, page.error);
    // A bookmark that names a book means that book, whichever one is picked on screen.
    const givenTitle = (said?.intent === 'bookmark' && said.book_title) || title || said?.book_title || '';
    const asked = said?.intent === 'question';
    // Lines marked by hand say what struck the reader, so without words of their own each one is a card.
    const marks = said?.intent === 'note' || asked ? [] : usableMarks(found, page.text);
    const reason = shelf.books.find((b) => !b.example && b.title.toLowerCase() === givenTitle.toLowerCase())?.reason ?? '';
    const [made, learned] = await Promise.all([
      asked
        ? answerPage({ page, question: text, title: givenTitle, language: user.language, reader: shelf }).then((r) => [r])
        : Promise.all((marks.length ? marks : ['']).map((mark) => makeCard({ page, note: text, title: givenTitle, language: user.language, mark, reason }))),
      text ? learn(shelf.memories, text) : [],
    ]);
    const cards: (CardFields & { answer?: string })[] = [];
    for (const m of made) {
      if ('error' in m) throw fail(422, m.error);
      cards.push(m);
    }
    const page0 = cards.find((m) => m.page)?.page ?? '';
    const bookTitle = givenTitle || cards.find((m) => m.book_title)?.book_title || UNSORTED;
    const thumb = photo ? await thumbnail(photo) : '';
    // Decks list the newest card first, so the last mark is saved first to keep page order.
    const added = cards.reverse().map((m) => store.addCard(user.id, bookTitle, m.author, {
      page: page0, passage: m.passage, takeaway: m.takeaway, tags: m.tags, note: asked ? '' : text,
      thumb, photo, turns: m.answer ? [{ q: text, a: m.answer, language: user.language }] : [], pageText: page.text,
    }, format));
    store.remember(user.id, learned);
    let { cardId, book } = added.at(-1)!;
    const reached = said?.intent === 'bookmark' ? { page: said.page || page0, chapter: said.chapter } : null;
    if (reached?.page || reached?.chapter) {
      book = store.setBookmark(user.id, book.title, reached);
      store.log(user.id, 'bookmarked', book.id);
    }
    for (const x of added) store.log(user.id, 'card_added', book.id, x.cardId);
    if (asked) store.log(user.id, 'question_asked', book.id, cardId);
    buildInBackground(user, book);
    return c.json({ kind: asked ? 'answer' : 'card', cardId, added: added.length, book, memories: store.memories(user.id) });
  });

  app.post('/api/cards/:id/ask', async (c) => {
    const user = c.get('user');
    const { cardId, bookId } = ownCard(c);
    const { question } = await json(c);
    if (typeof question !== 'string' || !question.trim()) throw fail(400, 'Ask something first.');
    const book = store.book(user.id, bookId)!;
    const card = book.cards.find((k) => k.id === cardId)!;
    const text = store.pageText(cardId);
    const photo = text ? null : store.photo(cardId);
    const q = question.trim().slice(0, 1000);
    const shelf = readerOf(user);
    const [r, learned] = await Promise.all([answerMore({
      book, page: { text, photo: photo && Buffer.from(photo) }, passage: card.passage || card.takeaway, turns: card.turns, question: q, language: user.language, reader: shelf,
    }), learn(shelf.memories, q)]);
    // The card may have moved while the answer was being written.
    const home = store.cardBook(user.id, cardId);
    if (!home || !store.addTurn(home, cardId, { q, a: r.answer, language: user.language })) throw fail(404, 'That card was removed.');
    store.remember(user.id, learned);
    store.log(user.id, 'question_asked', home, cardId);
    const updated = store.book(user.id, home)!;
    buildInBackground(user, updated);
    return c.json({ cardId, book: updated, memories: store.memories(user.id) });
  });

  app.get('/api/cards/:id/answers/:n/audio', async (c) => {
    const user = c.get('user');
    const { cardId, bookId } = ownCard(c);
    const turn = store.book(user.id, bookId)!.cards.find((k) => k.id === cardId)!.turns[Number(c.req.param('n'))];
    if (!turn) throw fail(404, 'That answer was not found.');
    const mp3 = await narrate(user.id, turn.a, turn.language);
    store.log(user.id, 'answer_played', bookId, cardId);
    return c.body(mp3, 200, { 'Content-Type': 'audio/mpeg' });
  });

  app.post('/api/cards/:id/move', async (c) => {
    const user = c.get('user');
    const { cardId, bookId } = ownCard(c);
    const { title } = await json(c);
    if (typeof title !== 'string' || !title.trim()) throw fail(400, 'Choose a book.');
    const to = store.moveCard(user.id, cardId, bookId, title.slice(0, 80));
    return c.json({ bookId: to, books: store.books(user.id) });
  });

  app.post('/api/books', async (c) => {
    const { title, author, format, finished } = await json(c);
    if (typeof title !== 'string' || !title.trim()) throw fail(400, 'Give the book a title.');
    const user = c.get('user');
    const b = store.addBook(user.id, title.slice(0, 80), typeof author === 'string' ? author.trim().slice(0, 60) : '', format === 'digital' ? 'digital' : 'physical');
    if (finished === true) store.setFinished(b.id, true);
    store.log(user.id, 'book_added', b.id);
    return c.json({ book: store.book(user.id, b.id) });
  });

  // The book a reader named while adding one. Nothing is saved until they confirm it.
  app.post('/api/books/match', async (c) => {
    const { text } = await json(c);
    if (typeof text !== 'string' || !text.trim()) throw fail(400, 'Say or type the book’s title first.');
    const found = await matchBook(text.trim().slice(0, 200));
    if (!found.title) throw fail(422, 'I could not tell which book that is. Try its title again.');
    const own = store.books(c.get('user').id).filter((b) => !b.example && b.title !== UNSORTED);
    const same = matchTitle(found.title, own.map((b) => b.title));
    const known = same ? own.find((b) => b.title === same)! : null;
    return c.json({ title: known?.title ?? found.title, author: known?.author || found.author, onShelf: !!known });
  });

  // Cards from what a reader recalls of a book they are partway through or have finished.
  app.post('/api/books/:id/recap', async (c) => {
    const user = c.get('user');
    const b = ownBook(c);
    const { text } = await json(c);
    if (typeof text !== 'string' || !text.trim()) throw fail(400, 'Say or type what has stayed with you first.');
    if (b.example || b.title === UNSORTED) throw fail(400, 'Add your own book first.');
    const made = await recapCards({ book: b, said: text.trim().slice(0, 2000), language: user.language });
    if (!made.length) throw fail(422, 'I could not find an idea from the book in that. Try saying one thing that stayed with you.');
    // Decks list the newest card first, so the last idea is saved first to keep the order they were said in.
    const added = [...made].reverse().map((m) => store.addCard(user.id, b.title, b.author, {
      page: '', passage: '', takeaway: m.takeaway, tags: m.tags, note: m.note, thumb: '', photo: null, turns: [], pageText: '',
    }, b.format));
    for (const x of added) store.log(user.id, 'card_added', b.id, x.cardId, 'recap');
    const book = added.at(-1)!.book;
    buildInBackground(user, book);
    return c.json({ book, cardIds: added.map((x) => x.cardId).reverse() });
  });

  // The same clips for every reader, so they are cached once.
  app.get('/api/prompts/:key/audio', async (c) => {
    const key = c.req.param('key');
    if (!isPromptKey(key)) throw fail(404, 'Not found.');
    return c.body(await narrate('prompts', PROMPTS[key], 'en-IN'), 200, { 'Content-Type': 'audio/mpeg' });
  });

  app.post('/api/memories', async (c) => {
    const { fact } = await json(c);
    if (typeof fact !== 'string' || !fact.trim()) throw fail(400, 'Write something first.');
    store.remember(c.get('user').id, [fact.slice(0, 140)]);
    return c.json({ memories: store.memories(c.get('user').id) });
  });

  app.delete('/api/memories/:id', (c) => {
    if (!store.forget(c.get('user').id, c.req.param('id'))) throw fail(404, 'That was already removed.');
    return c.json({ memories: store.memories(c.get('user').id) });
  });

  app.delete('/api/cards/:id', (c) => {
    const { cardId, bookId } = ownCard(c);
    store.deleteCard(bookId, cardId);
    return c.json({ book: store.book(c.get('user').id, bookId) });
  });

  app.post('/api/cards/:id/open', (c) => {
    const { cardId, bookId } = ownCard(c);
    store.log(c.get('user').id, 'card_opened', bookId, cardId);
    return c.json({ ok: true });
  });

  // "Remember this?" on Home: whether the reader recalled the card's takeaway before revealing it.
  app.post('/api/cards/:id/recall', async (c) => {
    const { cardId, bookId } = ownCard(c);
    const { remembered } = await json(c);
    if (typeof remembered !== 'boolean') throw fail(400, 'Say whether you remembered it.');
    store.log(c.get('user').id, remembered ? 'recall_right' : 'recall_wrong', bookId, cardId);
    return c.json({ ok: true });
  });

  app.put('/api/cards/:id/fold', async (c) => {
    const { cardId, bookId } = ownCard(c);
    const { folded } = await json(c);
    if (typeof folded !== 'boolean') throw fail(400, 'Say whether to fold the card.');
    if (store.book(c.get('user').id, bookId)?.example) throw fail(400, 'The example book cannot be changed.');
    store.foldCard(cardId, folded);
    store.log(c.get('user').id, folded ? 'card_folded' : 'card_unfolded', bookId, cardId);
    return c.json({ book: store.book(c.get('user').id, bookId) });
  });

  app.get('/api/cards/:id/photo', (c) => {
    const photo = store.photo(ownCard(c).cardId);
    if (!photo) throw fail(404, 'This card has no photo.');
    return c.body(new Uint8Array(photo), 200, { 'Content-Type': 'image/jpeg' });
  });

  app.patch('/api/books/:id', async (c) => {
    const user = c.get('user');
    const b = ownBook(c);
    const { title, finished, reason, position, page, bookmark } = await json(c);
    // The page the reader is on, typed in the book's title bar.
    if (bookmark !== undefined) {
      if (b.example) throw fail(400, 'The example book cannot be changed.');
      const at = typeof bookmark?.page === 'string' || typeof bookmark?.page === 'number' ? String(bookmark.page).replace(/[^\p{N}]/gu, '').slice(0, 5) : '';
      if (!at) throw fail(400, 'Give a page number.');
      store.setBookmark(user.id, b.title, { page: at, chapter: '' });
      store.log(user.id, 'bookmarked', b.id);
      return c.json({ book: ownBook(c) });
    }
    // Set while adding a book: why the reader chose it, and how far into it they are.
    if (typeof reason === 'string' || position !== undefined) {
      if (b.example) throw fail(400, 'The example book cannot be changed.');
      if (position !== undefined && !['starting', 'partway', 'finished'].includes(position)) throw fail(400, 'Choose where you are in the book.');
      if (typeof reason === 'string') {
        store.setReason(b.id, reason.trim().slice(0, 300));
        store.log(user.id, 'reason_set', b.id);
      }
      if (position !== undefined) {
        const at = typeof page === 'string' || typeof page === 'number' ? String(page).replace(/[^\p{N}]/gu, '').slice(0, 5) : '';
        store.setFinished(b.id, position === 'finished');
        if (position === 'finished') store.log(user.id, 'finished_set', b.id);
        // A finished book is marked even without a page, so the shelf shows its ribbon.
        if (position === 'finished' || (position === 'partway' && at)) {
          store.setBookmark(user.id, b.title, { page: at, chapter: '' });
          store.log(user.id, 'bookmarked', b.id);
        }
      }
      return c.json({ book: ownBook(c) });
    }
    if (typeof finished === 'boolean') {
      store.setFinished(b.id, finished);
      return c.json({ book: ownBook(c) });
    }
    if (typeof title !== 'string' || !title.trim()) throw fail(400, 'Give the book a title.');
    const r = store.renameBook(c.get('user').id, b.id, title.slice(0, 80));
    if (r === 'taken') throw fail(409, 'You already have a book with that title.');
    if (r === 'missing') throw fail(400, 'The example book cannot be renamed.');
    return c.json({ book: ownBook(c) });
  });

  const enoughCards = (b: Book) => { if (b.cards.length < 2) throw fail(400, 'Add at least two cards to this book first.'); };
  const stale = () => fail(409, 'Your cards changed while this was being written. Try again.');

  app.post('/api/books/:id/story', async (c) => {
    const { ifMissing } = await c.req.json<any>().catch(() => ({}));
    const b = ownBook(c); // read with no wait before the build starts, so cards and revision agree
    enoughCards(b);
    if (ifMissing === true && b.story) return c.json({ book: b });
    if (!await buildStory(c.get('user'), b)) throw stale();
    return c.json({ book: ownBook(c) });
  });

  app.post('/api/books/:id/collage', (c) => {
    store.log(c.get('user').id, 'collage_opened', ownBook(c).id);
    return c.json({ ok: true });
  });

  const summarising = new Map<string, Promise<void>>();
  const latestSummary = new Map<string, string>(); // book id to its most recent request, which alone may save
  app.post('/api/books/:id/summary', async (c) => {
    const user = c.get('user');
    const { focus } = await c.req.json<any>().catch(() => ({}));
    const b = ownBook(c); // read with no wait before writing starts, so cards and revision agree
    enoughCards(b);
    if (b.title === UNSORTED) throw fail(400, 'Move these pages to their books first.');
    const wish = typeof focus === 'string' ? focus.trim().slice(0, 500) : '';
    const rev = store.rev(b.id);
    const key = JSON.stringify([b.id, rev, user.language, wish]);
    latestSummary.set(b.id, key);
    let p = summarising.get(key);
    if (!p) {
      p = makeSummary({ book: b, reader: readerOf(user), focus: wish, language: user.language }).then((page) => {
        if (latestSummary.get(b.id) !== key) return;
        store.saveSummary(b.id, rev, { language: user.language, focus: wish, ...page });
        store.log(user.id, 'summary_built', b.id);
      }).finally(() => summarising.delete(key));
      summarising.set(key, p);
    }
    await p;
    return c.json({ book: ownBook(c) });
  });

  app.get('/api/books/:id/summary/:n/audio', async (c) => {
    const user = c.get('user');
    const b = ownBook(c);
    const n = Number(c.req.param('n'));
    const text = b.summary && summaryLines(b.summary)[n];
    if (!b.summary || !text) throw fail(404, 'That part of the summary was not found.');
    const mp3 = await narrate(user.id, text, b.summary.language);
    if (n === 0) store.log(user.id, 'summary_played', b.id);
    return c.body(mp3, 200, { 'Content-Type': 'audio/mpeg' });
  });

  app.get('/api/books/:id/story/:n/audio', async (c) => {
    const user = c.get('user');
    const b = ownBook(c);
    const n = Number(c.req.param('n'));
    const text = b.story && storyLines(b.story)[n];
    if (!text || !b.storyLanguage) throw fail(404, 'That part of the story was not found.');
    // The example book is the same for everyone; readers' own books are cached per reader.
    const mp3 = await narrate(b.example ? 'example' : user.id, text, b.storyLanguage);
    if (n === 0) store.log(user.id, 'story_played', b.id);
    return c.body(mp3, 200, { 'Content-Type': 'audio/mpeg' });
  });

  app.post('/api/books/:id/quiz', async (c) => {
    const user = c.get('user');
    const b = ownBook(c);
    enoughCards(b);
    const rev = store.rev(b.id);
    const quiz = await makeQuiz(b, user.language);
    if (!store.saveQuiz(b.id, rev, quiz)) throw stale();
    store.log(user.id, 'quiz_built', b.id);
    return c.json({ book: ownBook(c) });
  });

  app.post('/api/books/:id/quiz/answer', async (c) => {
    const b = ownBook(c);
    // Matched by text, not position: another tab may have replaced the quiz.
    const { question, option } = await json(c);
    const q = b.quiz?.find((x) => x.q === question);
    if (!q || !q.options.includes(option)) throw fail(400, 'That question is no longer in the quiz.');
    const correct = option === q.options[q.answer];
    store.log(c.get('user').id, correct ? 'quiz_right' : 'quiz_wrong', b.id, null, q.q);
    return c.json({ correct, stats: ownBook(c).stats });
  });

  app.post('/api/transcribe', async (c) => {
    const { audio } = await c.req.parseBody();
    if (!(audio instanceof File) || !audio.size) throw fail(400, 'No recording was received.');
    const mime = audio.type.split(';')[0];
    const ext = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav' }[mime];
    if (!ext) throw fail(400, 'This browser records in a format that is not supported.');
    const r = await transcribe(new Uint8Array(await audio.arrayBuffer()), { mime, filename: `note.${ext}` });
    return c.json({ text: r.text ?? '' });
  });

  app.all('/api/*', () => { throw fail(404, 'Not found.'); });
  // Browsers must check for a newer page and script on every load, or they keep running an old app.js after a deploy.
  app.use('*', serveStatic({ root: './web', onFound: (_path, c) => { c.header('Cache-Control', 'no-cache'); } }));
  return app;
}
