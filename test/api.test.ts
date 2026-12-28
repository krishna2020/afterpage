import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, test } from 'node:test';
import sharp from 'sharp';
import { toCard } from '../server/card.ts';
import { newRecoveryCode, normaliseRecoveryCode } from '../server/recovery.ts';
import { matchTitle, titleIn } from '../server/titles.ts';

// Stands in for Sarvam: records requests and returns canned replies.
const calls: { path: string; body: any }[] = [];
let status = 200;
let duringChat: (() => Promise<void>) | null = null;
let card: any;
let storyReplies: any[];
let intent: any;
let learned: string[];
let marked: string[];
let summaryReply: any;
let matchReply: any;
let recapReply: any;
const goodSummary = { line: 'Explain it to keep it.', passage: [{ text: 'What you kept.', cards: [1, 2, 9] }, { text: 'Start small.', cards: [2] }], remember: ['Explain it', 'Pause', 'Go daily', 'Too many'], try: 'Teach one page.' };
const goodCard = { book_title: 'Deep Work', author: 'Cal Newport', page: '42', passage: 'What you explain, you keep.', takeaway: 'Explain it.', tags: ['a', 'b', 'c', 'd'], error: '' };

const english = { title: 'Start', beats: [{ text: 'One.', cards: [1, 1, 9] }, { text: 'Two.', cards: [2] }], next: 'Watch for more.' };
const telugu = { title: 'మొదలు', beats: [{ text: 'ఒకటి.', cards: [1] }, { text: 'రెండు.', cards: [2] }], next: 'ముగింపు.' };
const dots = { title: '...', beats: [{ text: '...', cards: [1] }, { text: '...', cards: [2] }], next: '...' };

const sarvam = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  const isJSON = req.headers['content-type']?.includes('json');
  const body = isJSON ? JSON.parse(raw.toString()) : raw.toString('latin1');
  calls.push({ path: req.url!, body });
  const send = (o: unknown, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (status !== 200) return send({ error: 'secret detail' }, status);
  if (req.url!.endsWith('/parse')) return send({ job_id: 'j' });
  if (req.url!.endsWith('/status')) return send({ status: 'completed', usage: { pages_processed: 1 } });
  if (req.url!.endsWith('/results')) return send({ documents: [{ pages: [{ blocks: [{ text: 'Page text.', reading_order: 1 }] }] }] });
  if (req.url === '/text-to-speech') return send({ audios: [Buffer.from('mp3').toString('base64')] });
  if (req.url === '/speech-to-text') return send({ transcript: 'नमस्ते', language_code: 'hi-IN' });
  await duringChat?.();
  const reply = {
    card, intent,
    answer: { ...card, answer: 'It means this.' },
    followup: { answer: 'More simply, this.' },
    learned: { learned },
    marks: { marked },
    summary: summaryReply,
    match: matchReply,
    recap: recapReply,
    story: storyReplies.length > 1 ? storyReplies.shift() : storyReplies[0],
    quiz: { questions: [{ q: 'Which?', options: ['right', 'x', 'y', 'z'], answer: 0, why: 'Because.' }, { q: 'Bad', options: ['only'], answer: 3, why: '' }, { q: 'Blanks', options: ['', '...', '....', '.....'], answer: 0, why: '' }, { q: 'Twins', options: ['a', 'a', 'b', 'c'], answer: 0, why: '' }] },
  }[body.response_format.json_schema.name as 'card'];
  send({ choices: [{ message: { content: JSON.stringify(reply) } }], usage: {} });
});

let createApp: typeof import('../server/app.ts').createApp;
let openStore: typeof import('../server/db.ts').openStore;
before(async () => {
  await new Promise<void>((r) => sarvam.listen(0, '127.0.0.1', r));
  process.env.SARVAM_BASE_URL = `http://127.0.0.1:${(sarvam.address() as AddressInfo).port}`;
  process.env.SARVAM_API_KEY = 'test-key';
  ({ createApp } = await import('../server/app.ts'));
  ({ openStore } = await import('../server/db.ts'));
});
after(() => { sarvam.close(); });
beforeEach(() => { calls.length = 0; status = 200; duringChat = null; card = goodCard; storyReplies = [english]; intent = { intent: 'note', book_title: '', page: '', chapter: '' }; learned = []; marked = []; summaryReply = goodSummary; matchReply = { words: 'Dare to Lead', title: 'Dare to Lead', author: 'Brené Brown' }; recapReply = { cards: [{ said: 'clear is kind', takeaway: 'Saying it plainly is kind.', tags: ['candour', 'a', 'b', 'c'] }, { said: 'vulnerability', takeaway: 'Courage needs openness.', tags: [] }, { said: 'trust', takeaway: 'Trust is built in small moments.', tags: [] }, { said: 'extra', takeaway: 'A fourth idea.', tags: [] }] }; });

const photo = () => sharp({ create: { width: 60, height: 40, channels: 3, background: '#fff' } }).jpeg().toBuffer();

async function reader(app = createApp(openStore(':memory:'), 'gemma4', { autoStory: false })) {
  const first = await app.request('/api/state');
  const cookie = first.headers.get('set-cookie')!.split(';')[0];
  const req = async (path: string, method = 'GET', body?: unknown) => {
    const form = body instanceof FormData;
    const res = await app.request('/api' + path, {
      method, headers: { cookie, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: body ? (form ? body : JSON.stringify(body)) as BodyInit : undefined,
    });
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() as any : Buffer.from(await res.arrayBuffer()) };
  };
  const talk = async (o: { note?: string; title?: string; photo?: boolean; format?: string } = {}) => {
    const f = new FormData();
    if (o.photo !== false) f.append('photo', new Blob([await photo() as BlobPart], { type: 'image/jpeg' }), 'p.jpg');
    f.append('text', o.note ?? '');
    f.append('format', o.format ?? '');
    f.append('title', o.title ?? '');
    return req('/talk', 'POST', f);
  };
  return { app, req, addCard: talk, talk, state: await first.json() as any };
}

test('a new reader starts with the example book', async () => {
  const { state } = await reader();
  assert.equal(state.books.length, 1);
  assert.equal(state.books[0].example, true);
  assert.equal(state.books[0].cards.length, 4);
  const { story, cards } = state.books[0];
  assert.deepEqual(story.beats.map((b: any) => b.cards[0]), [...cards].map((c: any) => c.id), 'each beat names its card in this reader\'s copy');
});

test('a story names the cards each beat draws on, and narrates each beat then the closing line', async () => {
  const r = await reader();
  await r.addCard();
  const book = (await r.addCard()).body.book;
  const story = (await r.req(`/books/${book.id}/story`, 'POST')).body.book.story;
  const [first, second] = [...book.cards].reverse().map((c: any) => c.id); // cards are numbered in reading order
  assert.deepEqual(story.beats.map((b: any) => b.cards), [[first], [second]], 'repeated and unknown card numbers are dropped');
  assert.equal(story.next, 'Watch for more.');
  assert.match(promptOf('story'), /"n":1,"page":"42"/);
  assert.equal((await r.req(`/books/${book.id}/story/2/audio`)).status, 200);
  assert.equal(calls.at(-1)!.body.text, 'Watch for more.');
  await r.req(`/books/${book.id}/story/0/audio`);
  assert.equal(calls.at(-1)!.body.text, 'Start. One.');
  assert.equal((await r.req(`/books/${book.id}/story/3/audio`)).status, 404);
});

test('snap to card: detected title, tags capped, second card joins the same book', async () => {
  const r = await reader();
  const one = await r.addCard();
  assert.equal(one.status, 200);
  assert.equal(one.body.book.title, 'Deep Work');
  assert.deepEqual(one.body.book.cards[0].tags, ['a', 'b', 'c']);
  assert.match(one.body.book.cards[0].thumb, /^data:image\/jpeg/);
  const two = await r.addCard({ title: 'deep work' });
  assert.equal(two.body.book.id, one.body.book.id);
  assert.equal(two.body.book.cards.length, 2);
  assert.equal((await r.req(`/cards/${one.body.book.cards[0].id}/photo`)).status, 200);
});

test('the sarvam reader sends OCR text, not the image, to the chat model', async () => {
  const r = await reader(createApp(openStore(':memory:'), 'sarvam', { autoStory: false }));
  assert.equal((await r.addCard()).status, 200);
  const chat = calls.find((c) => c.body?.response_format?.json_schema.name === 'card')!;
  assert.equal(chat.body.model, 'sarvam-105b');
  assert.match(chat.body.messages[0].content, /<page>\nPage text\.\n<\/page>/);
});

test('an unreadable page or an empty form saves nothing', async () => {
  const r = await reader();
  card = { ...goodCard, error: 'This is a cat.' };
  const bad = await r.addCard();
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error, 'This is a cat.');
  assert.equal((await r.addCard({ photo: false })).status, 400);
  assert.equal((await r.req('/state')).body.books.length, 1);
});

test('a note without a photo never gets an invented passage', async () => {
  const r = await reader();
  const res = await r.addCard({ photo: false, note: 'habits add up' });
  assert.equal(res.body.book.cards[0].passage, '');
});

test('story and quiz need two cards, and are dropped when cards change', async () => {
  const r = await reader();
  const id = (await r.addCard()).body.book.id;
  assert.equal((await r.req(`/books/${id}/story`, 'POST')).status, 400);
  await r.addCard();
  assert.equal((await r.req(`/books/${id}/story`, 'POST')).body.book.story.beats.length, 2);
  const quiz = (await r.req(`/books/${id}/quiz`, 'POST')).body.book.quiz;
  assert.equal(quiz.length, 1);
  assert.equal(quiz[0].options[quiz[0].answer], 'right');
  const after = (await r.addCard()).body.book;
  assert.equal(after.story, null);
  assert.equal(after.quiz, null);
});

test('a story written from outdated cards is not saved', async () => {
  const r = await reader();
  await r.addCard();
  const id = (await r.addCard()).body.book.id;
  duringChat = async () => { duringChat = null; await r.addCard(); };
  assert.equal((await r.req(`/books/${id}/story`, 'POST')).status, 409);
  assert.equal((await r.req('/state')).body.books[0].story, null);
});

test('quiz answers and scores are recorded', async () => {
  const r = await reader();
  const book = r.state.books[0];
  const q0 = book.quiz[0];
  const a = q0.answer;
  assert.deepEqual((await r.req(`/books/${book.id}/quiz/answer`, 'POST', { question: q0.q, option: q0.options[a] })).body, { correct: true, stats: { right: 1, wrong: 0 } });
  assert.deepEqual((await r.req(`/books/${book.id}/quiz/answer`, 'POST', { question: q0.q, option: q0.options[(a + 1) % 4] })).body, { correct: false, stats: { right: 1, wrong: 1 } });
  assert.equal((await r.req(`/books/${book.id}/quiz/answer`, 'POST', { question: q0.q, option: 'nope' })).status, 400);
  assert.equal((await r.req(`/books/${book.id}/quiz/answer`, 'POST', { question: 'An older question?', option: q0.options[a] })).status, 400);
});

test('language changes the prompt and the narration voice', async () => {
  const r = await reader();
  assert.equal((await r.req('/settings', 'PUT', { language: 'xx' })).status, 400);
  await r.req('/settings', 'PUT', { language: 'te-IN' });
  storyReplies = [telugu];
  await r.addCard();
  const id = (await r.addCard()).body.book.id;
  await r.req(`/books/${id}/story`, 'POST');
  assert.match(promptOf('story'), /in Telugu/);
  assert.equal((await r.req(`/books/${id}/story/0/audio`)).body.toString(), 'mp3');
  assert.equal(calls.at(-1)!.body.language_code, 'te-IN');
  const n = calls.length;
  await r.req(`/books/${id}/story/0/audio`);
  assert.equal(calls.length, n, 'second play comes from the cache');
});

test('a placeholder story is retried once, then refused', async () => {
  const r = await reader();
  await r.req('/settings', 'PUT', { language: 'te-IN' });
  await r.addCard();
  const id = (await r.addCard()).body.book.id;
  storyReplies = [dots, telugu];
  assert.equal((await r.req(`/books/${id}/story`, 'POST')).body.book.story.title, 'మొదలు');
  storyReplies = [english];
  assert.equal((await r.req(`/books/${id}/story`, 'POST')).status, 502);
});

test('one reader cannot reach another reader\'s book, card or photo', async () => {
  const a = await reader();
  const b = await reader(a.app);
  const book = (await a.addCard()).body.book;
  const c = book.cards[0].id;
  for (const [path, method] of [[`/books/${book.id}/story`, 'POST'], [`/books/${book.id}/story/0/audio`, 'GET'], [`/cards/${c}/photo`, 'GET'], [`/cards/${c}/open`, 'POST'], [`/cards/${c}/recall`, 'POST'], [`/cards/${c}/fold`, 'PUT'], [`/cards/${c}/answers/0/audio`, 'GET'], [`/books/${book.id}/collage`, 'POST'], [`/cards/${c}`, 'DELETE']]) {
    assert.equal((await b.req(path, method)).status, 404, `${method} ${path}`);
  }
  assert.equal((await b.req(`/books/${book.id}`, 'PATCH', { title: 'x' })).status, 404);
  assert.equal((await b.req(`/cards/${c}/ask`, 'POST', { question: 'x' })).status, 404);
  assert.equal((await b.req(`/cards/${c}/move`, 'POST', { title: 'x' })).status, 404);
  const fact = (await a.req('/memories', 'POST', { fact: 'likes tea' })).body.memories[0];
  assert.equal((await b.req(`/memories/${fact.id}`, 'DELETE')).status, 404);
  assert.deepEqual((await b.req('/state')).body.memories, []);
  assert.equal((await a.app.request(`/api/cards/${c}/photo`)).status, 401);
  assert.equal((await a.req('/state')).body.books[0].cards.length, 1);
});

test('a recall answer needs a yes or no', async () => {
  const r = await reader();
  const c = (await r.addCard()).body.book.cards[0].id;
  assert.equal((await r.req(`/cards/${c}/recall`, 'POST', { remembered: true })).status, 200);
  assert.equal((await r.req(`/cards/${c}/recall`, 'POST', { remembered: false })).status, 200);
  assert.equal((await r.req(`/cards/${c}/recall`, 'POST', { remembered: 'yes' })).status, 400);
});

test('a card can be folded and unfolded', async () => {
  const r = await reader();
  const c = (await r.addCard()).body.book.cards[0].id;
  assert.equal((await r.req(`/cards/${c}/fold`, 'PUT', { folded: true })).body.book.cards[0].folded, true);
  assert.equal((await r.req('/state')).body.books[0].cards[0].folded, true);
  assert.equal((await r.req(`/cards/${c}/fold`, 'PUT', { folded: false })).body.book.cards[0].folded, false);
  assert.equal((await r.req(`/cards/${c}/fold`, 'PUT', { folded: 'yes' })).status, 400);
});

test('renaming to an existing title is refused', async () => {
  const r = await reader();
  const one = (await r.addCard()).body.book;
  await r.addCard({ title: 'Other' });
  assert.equal((await r.req(`/books/${one.id}`, 'PATCH', { title: 'other' })).status, 409);
  assert.equal((await r.req(`/books/${one.id}`, 'PATCH', { title: 'New' })).body.book.title, 'New');
});

test('the bookmark page can be typed in', async () => {
  const r = await reader();
  const id = (await r.addCard()).body.book.id;
  assert.equal((await r.req(`/books/${id}`, 'PATCH', { bookmark: { page: ' 72 ' } })).body.book.bookmark.page, '72');
  assert.equal((await r.req(`/books/${id}`, 'PATCH', { bookmark: { page: 'abc' } })).status, 400);
  const example = (await r.req('/state')).body.books.find((b: any) => b.example);
  assert.equal((await r.req(`/books/${example.id}`, 'PATCH', { bookmark: { page: '5' } })).status, 400);
});

test('voice notes are transcribed, unknown formats refused', async () => {
  const r = await reader();
  const send = (type: string) => { const f = new FormData(); f.append('audio', new Blob(['x'], { type }), 'n'); return r.req('/transcribe', 'POST', f); };
  assert.equal((await send('audio/webm;codecs=opus')).body.text, 'नमस्ते');
  assert.equal((await send('text/plain')).status, 400);
});

test('Sarvam errors do not leak to the reader', async () => {
  const r = await reader();
  status = 403;
  const res = await r.addCard();
  assert.equal(res.status, 502);
  assert.doesNotMatch(JSON.stringify(res.body), /secret detail|test-key/);
});

const promptOf = (name: string) => {
  const c = calls.findLast((x) => x.body?.response_format?.json_schema.name === name)!.body.messages[0].content;
  return typeof c === 'string' ? c : c[0].text;
};

test('a question is answered, kept on the card, and can be followed up', async () => {
  const r = await reader(createApp(openStore(':memory:'), 'sarvam', { autoStory: false }));
  intent.intent = 'question';
  learned = ['Manages a small team'];
  const first = (await r.talk({ note: 'What does she mean?' })).body;
  assert.equal(first.kind, 'answer');
  const c = first.book.cards[0];
  assert.deepEqual(c.turns, [{ q: 'What does she mean?', a: 'It means this.', language: 'en-IN' }]);
  assert.equal(c.note, '');
  assert.deepEqual(first.memories.map((m: any) => m.fact), ['Manages a small team']);

  const more = (await r.req(`/cards/${c.id}/ask`, 'POST', { question: 'Simpler?' })).body;
  assert.equal(more.book.cards[0].turns.length, 2);
  assert.equal(more.memories.length, 1, 'the same fact is not stored twice');
  assert.match(promptOf('followup'), /Manages a small team/);
  assert.match(promptOf('followup'), /<page>\nPage text\.\n<\/page>/);
  assert.equal((await r.req(`/cards/${c.id}/answers/1/audio`)).body.toString(), 'mp3');
  assert.equal((await r.req(`/cards/${c.id}/answers/9/audio`)).status, 404);

  await r.req(`/memories/${more.memories[0].id}`, 'DELETE');
  learned = [];
  await r.req(`/cards/${c.id}/ask`, 'POST', { question: 'Again?' });
  assert.doesNotMatch(promptOf('followup'), /Manages a small team/, 'a forgotten fact is no longer used');
});

test('bookmarks: named book, current book, last page, and asking when unclear', async () => {
  const r = await reader();
  intent = { intent: 'bookmark', spoken_book: 'dare to lead', book_title: 'Dare to Lead', page: '40', chapter: '' };
  const named = (await r.talk({ photo: false, note: 'page 40 of dare to lead' })).body;
  assert.equal(named.kind, 'bookmark');
  assert.equal(named.book.title, 'Dare to Lead');
  assert.equal(named.book.bookmark.page, '40');
  assert.equal(named.book.cards.length, 0);

  intent = { intent: 'bookmark', book_title: '', page: '52', chapter: '' };
  assert.equal((await r.talk({ photo: false, note: 'page 52', title: 'Dare to Lead' })).body.book.bookmark.page, '52');
  assert.equal((await r.talk({ photo: false, note: 'page 52' })).status, 422);

  intent = { intent: 'bookmark', book_title: '', page: '', chapter: '' };
  assert.equal((await r.talk({ photo: false, note: 'mark it', title: 'Dare to Lead' })).status, 422);
  intent.intent = 'note';
  await r.talk({ title: 'Dare to Lead' });
  intent.intent = 'bookmark';
  assert.equal((await r.talk({ photo: false, note: 'mark it', title: 'Dare to Lead' })).body.book.bookmark.page, '42');
});

test('a bookmark with a photo goes to the book it names, not the one picked', async () => {
  const r = await reader();
  intent = { intent: 'bookmark', spoken_book: 'Sapiens', book_title: 'Sapiens', page: '40', chapter: '' };
  const { book } = (await r.talk({ note: 'page 40 of Sapiens', title: 'Deep Work' })).body;
  assert.equal(book.title, 'Sapiens');
  assert.equal(book.bookmark.page, '40');
});

test('each line marked on the page becomes a card, and they move together', async () => {
  const r = await reader(createApp(openStore(':memory:'), 'gemma4', { autoStory: false }));
  card = { ...goodCard, book_title: '' };
  marked = ['The first line I marked', 'The second line I marked', 'too short'];
  const { book, cardId, added } = (await r.talk()).body;
  assert.equal(added, 2);
  assert.deepEqual(book.cards.map((c: any) => c.passage), marked.slice(0, 2));
  const moved = (await r.req(`/cards/${cardId}/move`, 'POST', { title: 'Dare to Lead' })).body;
  assert.equal(moved.books[0].cards.length, 2);

  assert.equal((await r.talk({ note: 'my own thought' })).body.added, 1, 'a note is about one thing');
});

test('marks that are not in the page text are ignored', async () => {
  const r = await reader(createApp(openStore(':memory:'), 'sarvam', { autoStory: false }));
  marked = ['Words that nobody printed here'];
  const { book } = (await r.talk()).body;
  assert.equal(book.cards.length, 1);
  assert.equal(book.cards[0].passage, goodCard.passage);
});

test('a page from an unknown book waits to be sorted, then moves', async () => {
  const r = await reader();
  card = { ...goodCard, book_title: '', author: '' };
  const { book, cardId } = (await r.talk()).body;
  assert.equal(book.title, 'Unsorted pages');
  const moved = (await r.req(`/cards/${cardId}/move`, 'POST', { title: 'Dare to Lead' })).body;
  assert.deepEqual(moved.books.map((b: any) => b.title), ['Dare to Lead', 'Meditations']);
  assert.equal(moved.books[0].cards[0].id, cardId);
});

test('stories are written in the background and shared with a waiting request', async () => {
  const r = await reader(createApp(openStore(':memory:'), 'gemma4'));
  await r.talk();
  const id = (await r.talk()).body.book.id;
  assert.equal((await r.req(`/books/${id}/story`, 'POST')).body.book.story.beats.length, 2);
  const stories = () => calls.filter((c) => c.body?.response_format?.json_schema.name === 'story').length;
  assert.equal(stories(), 1);
  assert.equal((await r.req(`/books/${id}/story`, 'POST', { ifMissing: true })).body.book.story.beats.length, 2);
  assert.equal(stories(), 1, 'a finished story is reused');
  await r.req(`/books/${id}/story`, 'POST');
  assert.equal(stories(), 2, 'Rebuild writes another');
});

test('shelf: add a finished digital book', async () => {
  const r = await reader();
  const b = (await r.req('/books', 'POST', { title: 'Sapiens', author: 'Harari', format: 'digital', finished: true })).body.book;
  assert.equal(b.format, 'digital');
  assert.equal(b.finished, true);
  assert.equal((await r.req(`/books/${b.id}`, 'PATCH', { finished: false })).body.book.finished, false);
  assert.equal((await r.req('/books', 'POST', { title: ' ' })).status, 400);
});

test('spoken titles match the shelf only when they are close', () => {
  const shelf = ['The Reading Habit', 'Sapiens: A Brief History of Humankind', 'Atomic Habits'];
  assert.equal(matchTitle('reading habit', shelf), 'The Reading Habit');
  assert.equal(matchTitle('Sapiens', shelf), 'Sapiens: A Brief History of Humankind');
  assert.equal(matchTitle('Atomic Habit', shelf), 'Atomic Habits');
  assert.equal(matchTitle('Dare to Lead', shelf), null);
  assert.equal(matchTitle('', shelf), null);
  assert.equal(titleIn('bookmark page 9 in reading habit', shelf), 'The Reading Habit');
  assert.equal(titleIn('bookmark page 9', shelf), null);
});

test('only page numbers are kept as page numbers', () => {
  const page = (p: string) => (toCard({ page: p }, '') as any).page;
  assert.deepEqual(['19', 'p. 42', 'xiv', 'As a group, ', '', 'civil war'].map(page), ['19', '42', 'xiv', '', '', '']);
});

test('passages are cut to 35 words', () => {
  const { passage } = toCard({ passage: 'be '.repeat(50) }, '') as any;
  assert.equal(passage.split(' ').length, 35);
});

test('renaming a book drops the story and quiz written under the old title', async () => {
  const r = await reader();
  await r.talk();
  const id = (await r.talk()).body.book.id;
  await r.req(`/books/${id}/story`, 'POST');
  assert.ok((await r.req(`/books/${id}`, 'PATCH', { title: goodCard.book_title })).body.book.story, 'same title keeps it');
  assert.equal((await r.req(`/books/${id}`, 'PATCH', { title: 'Another title' })).body.book.story, null);
});

test('an e-book page moved to a new book keeps it digital', async () => {
  const r = await reader();
  const { book } = (await r.req('/books', 'POST', { title: 'Screens', format: 'digital' })).body;
  const { cardId } = (await r.talk({ title: book.title })).body;
  const { books, bookId } = (await r.req(`/cards/${cardId}/move`, 'POST', { title: 'Sapiens' })).body;
  assert.equal(books.find((b: any) => b.id === bookId).format, 'digital');
});

test('a card with no real takeaway is not saved', async () => {
  const r = await reader();
  card = { ...goodCard, takeaway: '...' };
  assert.equal((await r.talk()).status, 502);
  assert.equal((await r.req('/state')).body.books.length, 1);
  assert.equal((await r.talk({ note: 'my own thought' })).body.book.cards[0].takeaway, 'my own thought');
});

test('unsorted printed and e-book pages keep their own format when moved', async () => {
  const r = await reader();
  card = { ...goodCard, book_title: '' };
  await r.talk({ format: 'digital' });
  const printed = (await r.talk({ photo: false, note: 'a thought about a printed page' })).body.cardId;
  const { books, bookId } = (await r.req(`/cards/${printed}/move`, 'POST', { title: 'On paper' })).body;
  assert.equal(books.find((b: any) => b.id === bookId).format, 'physical');
  const ebook = books.find((b: any) => b.title === 'Unsorted pages').cards[0].id;
  const after = (await r.req(`/cards/${ebook}/move`, 'POST', { title: 'On screen' })).body;
  assert.equal(after.books.find((b: any) => b.id === after.bookId).format, 'digital');
});

test('recovery codes are 80 random bits, typed forgivingly', () => {
  const code = newRecoveryCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.notEqual(newRecoveryCode(), code);
  assert.equal(normaliseRecoveryCode(` ${code.toLowerCase().replace(/-/g, ' ')} `), code);
  assert.equal(normaliseRecoveryCode('O1IL-0000-0000-0000'), '0111-0000-0000-0000');
  assert.equal(normaliseRecoveryCode('ABCD-EFGH'), null);
  assert.equal(normaliseRecoveryCode('UUUU-0000-0000-0000'), null);
});

test('a key opens the same shelf on a new browser, and a new key replaces the old', async () => {
  const a = await reader();
  await a.addCard();
  assert.equal(a.state.hasKey, false);
  const { code } = (await a.req('/key', 'POST', {})).body;
  assert.equal((await a.req('/state')).body.hasKey, true);

  const restore = (key: unknown, cookie = '') => a.app.request('/api/restore', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: JSON.stringify({ code: key }),
  });
  const res = await restore(code.toLowerCase().replace(/-/g, ''));
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie')!.split(';')[0];
  const shelf = await (await a.app.request('/api/state', { headers: { cookie } })).json() as any;
  assert.deepEqual(shelf.books.map((b: any) => b.id), (await a.req('/state')).body.books.map((b: any) => b.id));
  assert.equal(shelf.books.find((b: any) => !b.example).cards.length, 1);
  assert.equal((await a.req('/state')).status, 200, 'the first browser stays signed in');

  // A browser that already has its own shelf can switch to the keyed one.
  const b = await reader(a.app);
  const switched = await restore(code, (await b.app.request('/api/state')).headers.get('set-cookie')!.split(';')[0]);
  assert.equal(switched.status, 200);

  // A new key signs out every other browser, so a leaked key stops giving access.
  const { code: next } = (await a.req('/key', 'POST', {})).body;
  assert.notEqual(next, code);
  assert.equal((await a.app.request('/api/books/x', { method: 'PATCH', headers: { cookie } })).status, 401);
  assert.equal((await a.req('/state')).body.books.length, shelf.books.length, 'the browser that made the key stays signed in');
  assert.equal((await restore(code)).status, 404);
  assert.equal((await restore(next)).status, 200);
});

test('a wrong or malformed key signs nobody in', async () => {
  const { app } = await reader();
  for (const code of ['0000-0000-0000-0000', 'nonsense', 42, undefined]) {
    const res = await app.request('/api/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    assert.equal(res.status, 404, String(code));
    assert.equal(res.headers.get('set-cookie'), null);
  }
  const empty = await app.request('/api/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' });
  assert.equal(empty.status, 404);
});

test('a cross-site form cannot switch a browser to another shelf', async () => {
  const a = await reader();
  const { code } = (await a.req('/key', 'POST', {})).body;
  const res = await a.app.request('/api/restore', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ code }) });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('set-cookie'), null);
  const cookie = (await a.app.request('/api/state')).headers.get('set-cookie')!.split(';')[0];
  const rotate = await a.app.request('/api/key', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(rotate.status, 400, 'a cross-site form cannot replace a key either');
});

test('a story stored as slides or a summary stored as sections counts as none, and the example book gets the journey', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'afterpage-'));
  try {
    const file = path.join(dir, 'slides.db');
    const store = openStore(file);
    const { user } = store.createUser();
    const own = store.addBook(user.id, 'Deep Work', '', 'physical').id;
    store.close();
    const raw = new DatabaseSync(file);
    raw.prepare('UPDATE books SET story = ?, summary = ?').run(JSON.stringify([{ title: 'Start', body: 'One.' }]), JSON.stringify({ language: 'en-IN', focus: '', sections: [] }));
    raw.close();
    const reopened = openStore(file);
    const [example] = reopened.books(user.id).filter((b) => b.example);
    assert.deepEqual(example.story!.beats.map((b) => b.cards[0]), example.cards.map((c) => c.id));
    assert.equal(reopened.book(user.id, own)!.story, null);
    assert.equal(reopened.book(user.id, own)!.summary, null);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readers from a database made before sessions keep their shelf', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'afterpage-'));
  try {
    const file = path.join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE users (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, language TEXT NOT NULL, ts INTEGER NOT NULL)');
    const { createHash } = await import('node:crypto');
    old.prepare('INSERT INTO users VALUES (?,?,?,?)').run('u1', createHash('sha256').update('old-token').digest('hex'), 'te-IN', 1);
    old.close();
    const store = openStore(file);
    assert.deepEqual({ ...store.userByToken('old-token') }, { id: 'u1', language: 'te-IN' });
    assert.equal(store.hasRecoveryCode('u1'), false);
    const code = store.newRecoveryCode('u1', 'old-token');
    assert.equal(store.restore(code)!.user.id, 'u1');
    assert.equal(store.createUser().user.language, 'en-IN', 'new readers still insert with the added column');
    const browser = store.restore(code)!.token;
    store.newRecoveryCode('u1', browser);
    store.close();
    const reopened = openStore(file);
    assert.equal(reopened.userByToken('old-token'), undefined, 'a revoked first-browser session is not recreated on restart');
    assert.equal(reopened.userByToken(browser)!.id, 'u1');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a summary is written from the book cards, points back to them, and can be heard', async () => {
  const r = await reader();
  await r.addCard();
  const { book } = (await r.addCard({ title: 'Deep Work', note: 'this is how I study' })).body;
  const ids = book.cards.map((c: any) => c.id);
  const done = (await r.req(`/books/${book.id}/summary`, 'POST', { focus: ' for exams ' })).body.book;
  assert.deepEqual(done.summary.passage.map((s: any) => s.cards.length), [2, 1]);
  assert.ok(done.summary.passage[0].cards.every((id: string) => ids.includes(id)));
  assert.equal(done.summary.line, 'Explain it to keep it.');
  assert.equal(done.summary.remember.length, 3);
  assert.equal(done.summary.focus, 'for exams');
  assert.equal(done.summaryCurrent, true);
  const sent = JSON.stringify(calls.find((c) => c.body?.response_format?.json_schema.name === 'summary')!.body);
  assert.match(sent, /this is how I study/);
  assert.match(sent, /for exams/);
  assert.equal((await r.req(`/books/${book.id}/summary/1/audio`)).status, 200);
  assert.equal(calls.at(-1)!.body.text, 'What you kept. Start small.', 'the passage is read as one clip');
  assert.equal((await r.req(`/books/${book.id}/summary/3/audio`)).status, 200);
  assert.equal(calls.at(-1)!.body.text, 'Teach one page.');
  assert.equal((await r.req(`/books/${book.id}/summary/4/audio`)).status, 404);

  const more = (await r.addCard({ title: 'Deep Work' })).body.book;
  assert.equal(more.summaryCurrent, false);
  assert.equal(more.summary.passage.length, 2);
});

test('a summary needs two cards, refuses empty replies, and stays private', async () => {
  const app = createApp(openStore(':memory:'), 'gemma4', { autoStory: false });
  const r = await reader(app), other = await reader(app);
  const { book } = (await r.addCard()).body;
  assert.equal((await r.req(`/books/${book.id}/summary`, 'POST', {})).status, 400);
  await r.addCard({ title: 'Deep Work' });
  summaryReply = { ...goodSummary, line: '...' };
  assert.equal((await r.req(`/books/${book.id}/summary`, 'POST', {})).status, 502);
  summaryReply = { ...goodSummary, passage: [{ text: 'Made up.', cards: [] }, { text: 'Also made up.', cards: [9] }] };
  assert.equal((await r.req(`/books/${book.id}/summary`, 'POST', {})).status, 502);
  summaryReply = goodSummary;
  assert.equal((await other.req(`/books/${book.id}/summary`, 'POST', {})).status, 404);
  assert.equal((await r.req(`/books/${book.id}/summary`, 'POST', {})).status, 200);
  assert.equal((await other.req(`/books/${book.id}/summary/0/audio`)).status, 404);
});

test('when two summaries are asked for at once, the later request is the one kept', async () => {
  const r = await reader();
  await r.addCard();
  const { book } = (await r.addCard({ title: 'Deep Work' })).body;
  let release!: () => void;
  const gate = new Promise<void>((ok) => { release = ok; });
  duringChat = () => gate;
  const first = r.req(`/books/${book.id}/summary`, 'POST', { focus: 'first' });
  await new Promise((ok) => setTimeout(ok, 20));
  const second = r.req(`/books/${book.id}/summary`, 'POST', { focus: 'second' });
  await new Promise((ok) => setTimeout(ok, 20));
  release();
  await Promise.all([first, second]);
  assert.equal((await r.req('/state')).body.books.find((b: any) => b.id === book.id).summary.focus, 'second');
});

test('page files are revalidated on every load, so a deploy reaches open browsers', async () => {
  const app = createApp(openStore(':memory:'), 'gemma4', { autoStory: false });
  for (const path of ['/', '/app.js', '/style.css']) {
    const res = await app.request(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('cache-control'), 'no-cache', path);
  }
});

const addingBook = async () => {
  const r = await reader();
  const book = (await r.req('/books', 'POST', { title: 'Dare to Lead', author: 'Brené Brown' })).body.book;
  return { r, book };
};

test('adding a book: the spoken title is matched without saving, and a shelf book is recognised', async () => {
  const r = await reader();
  const found = await r.req('/books/match', 'POST', { text: 'డేర్ టు లీడ్' });
  assert.deepEqual(found.body, { title: 'Dare to Lead', author: 'Brené Brown', onShelf: false });
  assert.match(promptOf('match'), /డేర్ టు లీడ్/);
  assert.equal((await r.req('/state')).body.books.length, 1, 'nothing is saved until the reader confirms');
  await r.req('/books', 'POST', { title: 'Dare To Lead', author: '' });
  assert.deepEqual((await r.req('/books/match', 'POST', { text: 'dare to lead' })).body, { title: 'Dare To Lead', author: 'Brené Brown', onShelf: true });
  assert.equal((await r.req('/books/match', 'POST', { text: ' ' })).status, 400);
  matchReply = { words: 'The Quiet Garden', title: 'Dune', author: 'Frank Herbert' };
  assert.deepEqual((await r.req('/books/match', 'POST', { text: 'the quiet gardn' })).body, { title: 'The Quiet Garden', author: '', onShelf: false }, 'an unrelated famous book is not offered');
  matchReply = { words: '', title: '', author: '' };
  assert.equal((await r.req('/books/match', 'POST', { text: 'hmm' })).status, 422);
});

test('adding a book: where the reader is sets the bookmark or finished flag', async () => {
  const { r, book } = await addingBook();
  const at = (body: unknown) => r.req(`/books/${book.id}`, 'PATCH', body);
  assert.equal((await at({ position: 'starting' })).body.book.bookmark, null);
  const partway = (await at({ position: 'partway', page: 'p. 64' })).body.book;
  assert.equal(partway.bookmark.page, '64');
  assert.equal(partway.finished, false);
  const done = (await at({ position: 'finished' })).body.book;
  assert.equal(done.finished, true);
  assert.equal(done.bookmark.page, '');
  assert.equal((await at({ position: 'halfway' })).status, 400);
  const example = (await r.req('/state')).body.books.find((b: any) => b.example);
  assert.equal((await r.req(`/books/${example.id}`, 'PATCH', { position: 'finished' })).status, 400, 'the example book stays as it is');
  assert.equal((await r.req('/state')).body.books.length, 2, 'no copy of a book is made');
  const other = await reader();
  assert.equal((await other.req(`/books/${book.id}`, 'PATCH', { reason: 'mine now' })).status, 404);
});

test('the reason a book was chosen is kept and steers its cards, story, quiz and summary', async () => {
  const { r, book } = await addingBook();
  const saved = (await r.req(`/books/${book.id}`, 'PATCH', { reason: '  Help with my work. I just became a team lead  ' })).body.book;
  assert.equal(saved.reason, 'Help with my work. I just became a team lead');
  card = { ...goodCard, book_title: 'Dare to Lead' };
  await r.talk({ title: 'Dare to Lead' });
  assert.match(promptOf('card'), /chose this book, in their words: "Help with my work/);
  await r.talk({ title: 'Dare to Lead' });
  await r.req(`/books/${book.id}/story`, 'POST');
  assert.match(promptOf('story'), /team lead/);
  await r.req(`/books/${book.id}/quiz`, 'POST');
  assert.match(promptOf('quiz'), /team lead/);
  await r.req(`/books/${book.id}/summary`, 'POST', {});
  assert.match(promptOf('summary'), /team lead/);
  assert.equal((await r.req(`/books/${book.id}`, 'PATCH', { reason: 'x'.repeat(400) })).body.book.reason.length, 300);
});

test('a book from a database made before reasons gets an empty reason', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'afterpage-'));
  try {
    const file = path.join(dir, 'old.db');
    const first = openStore(file);
    const { user } = first.createUser();
    first.close();
    const old = new DatabaseSync(file);
    old.exec('ALTER TABLE books DROP COLUMN reason');
    old.close();
    const store = openStore(file);
    assert.equal(store.books(user.id)[0].reason, '');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a voice recap makes up to three cards with no passage, in the order they were said', async () => {
  const { r, book } = await addingBook();
  await r.req(`/books/${book.id}`, 'PATCH', { reason: 'lead my team' });
  const res = await r.req(`/books/${book.id}/recap`, 'POST', { text: 'Clear is kind, vulnerability, trust and more' });
  assert.equal(res.status, 200);
  assert.match(promptOf('recap'), /Clear is kind/);
  assert.match(promptOf('recap'), /lead my team/);
  const made = res.body.cardIds.map((id: string) => res.body.book.cards.find((c: any) => c.id === id));
  assert.deepEqual(made.map((c: any) => c.takeaway), ['Saying it plainly is kind.', 'Courage needs openness.', 'Trust is built in small moments.']);
  assert.ok(made.every((c: any) => c.passage === '' && c.page === '' && c.thumb === ''), 'no page was seen, so nothing is quoted');
  assert.equal(made[0].note, 'clear is kind');
  assert.deepEqual(made[0].tags, ['candour', 'a', 'b']);
  assert.equal((await r.req(`/books/${book.id}/recap`, 'POST', { text: '' })).status, 400);
  recapReply = { cards: [] };
  assert.equal((await r.req(`/books/${book.id}/recap`, 'POST', { text: 'umm' })).status, 422);
  const example = (await r.req('/state')).body.books.find((b: any) => b.example);
  assert.equal((await r.req(`/books/${example.id}/recap`, 'POST', { text: 'hi' })).status, 400);
  const other = await reader();
  assert.equal((await other.req(`/books/${book.id}/recap`, 'POST', { text: 'hi' })).status, 404);
});

test('the add-a-book questions are sent with the state and read aloud once for everyone', async () => {
  const a = await reader();
  assert.equal(a.state.prompts.reason, 'What made you choose this book?');
  const store = openStore(':memory:');
  const app = createApp(store, 'gemma4', { autoStory: false });
  const one = await reader(app), two = await reader(app);
  assert.equal((await one.req('/prompts/reason/audio')).status, 200);
  assert.equal(calls.at(-1)!.body.text, 'What made you choose this book?');
  const spoken = calls.filter((c) => c.path === '/text-to-speech').length;
  assert.equal((await two.req('/prompts/reason/audio')).status, 200);
  assert.equal(calls.filter((c) => c.path === '/text-to-speech').length, spoken, 'the second reader gets the cached clip');
  assert.equal((await one.req('/prompts/nope/audio')).status, 404);
  assert.equal((await one.req('/prompts/__proto__/audio')).status, 404);
});
