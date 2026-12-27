import { CARD_SCHEMA, cardPrompt, clip, hasWords, overlap, quoted, reasonLine, toCard, wordCount } from './card.ts';
import type { Book, Question, Story, SummaryPage, Turn } from './db.ts';
import { isWritten, type Language, LANGUAGES, writeIn } from './language.ts';
import { chatJSON, FatalError, parsePage } from './sarvam.ts';
import { matchTitle, titleIn } from './titles.ts';

export type PageReader = 'sarvam' | 'gemma4';

type Page = { photo: Buffer | null; text: string };

// Document AI text is kept with the card so follow-up questions need no second read.
export async function readPage(photo: Buffer | null, reader: PageReader): Promise<Page | { error: string }> {
  if (!photo || reader === 'gemma4') return { photo, text: '' };
  const { text } = await parsePage(photo);
  if (!text.trim()) return { error: 'No text could be read on that page. Try again with more light.' };
  return { photo, text: text.slice(0, 12_000) };
}

// The model and message content that can see this page.
const seeing = (page: Page, prompt: string) => (page.photo && !page.text
  ? {
      model: 'gemma4' as const,
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${page.photo.toString('base64')}` } },
      ],
    }
  : { model: 'sarvam-105b' as const, content: prompt });

const sourceOf = (page: Page) => (page.text ? 'text' : page.photo ? 'photo' : 'note');

const MAX_MARKS = 4;

// Lines the reader highlighted or underlined. Only a model that sees the photo can tell; OCR text drops them.
export async function readMarks(photo: Buffer): Promise<string[]> {
  const { data } = await chatJSON({
    model: 'gemma4', name: 'marks', maxTokens: 800, temperature: 0,
    schema: { type: 'object', properties: { marked: { type: 'array', items: { type: 'string' } } }, required: ['marked'], additionalProperties: false },
    content: [
      { type: 'text', text: 'A reader may have marked parts of this book page by hand with a highlighter, underline or pen. Return "marked": the exact printed words of each marked part, in reading order, joining words split across lines. Printed bold, italics and headings are not marks. Return [] if nothing is marked by hand.' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${photo.toString('base64')}` } },
    ],
  });
  return (Array.isArray(data.marked) ? data.marked : []).map((m: unknown) => String(m).trim());
}

// Drops marks too short to mean anything and, where the page text is known, any not found in it.
export const usableMarks = (marks: string[], pageText: string) =>
  marks.filter((m, i) => wordCount(m) >= 3 && marks.indexOf(m) === i && (!pageText || (overlap(m, pageText) ?? 0) >= 0.6)).slice(0, MAX_MARKS);

export const makeCard = (o: { page: Page; note: string; title: string; language: Language; mark?: string; reason?: string }) => twice(async () => {
  const { page, note, title, language, mark = '', reason = '' } = o;
  const source = sourceOf(page);
  const r = await chatJSON({ name: 'card', schema: CARD_SCHEMA, ...seeing(page, cardPrompt({ note, title, language, source, ocrText: page.text || null, mark, reason })) });
  const card = toCard(mark ? { ...r.data, passage: mark, error: '' } : source === 'note' ? { ...r.data, passage: '', error: '' } : r.data, note);
  if (!('error' in card) && !card.takeaway) throw new Error('card had no takeaway');
  return card;
});

export type Intent = { intent: 'note' | 'question' | 'bookmark'; book_title: string; page: string; chapter: string };

export async function readIntent(text: string, shelf: string[]): Promise<Intent> {
  const s = { type: 'string' };
  const { data } = await chatJSON({
    model: 'sarvam-105b', name: 'intent', maxTokens: 300, temperature: 0,
    schema: {
      type: 'object', additionalProperties: false, required: ['intent', 'spoken_book', 'book_title', 'page', 'chapter'],
      // spoken_book comes first so the model notes that a book was named before working out its title.
      properties: { intent: { type: 'string', enum: ['note', 'question', 'bookmark'] }, spoken_book: s, book_title: s, page: s, chapter: s },
    },
    content: `A reader said this to their reading app, in any language: ${quoted(text)}.\n` +
      'Choose "intent": "bookmark" if they are telling the app which page or chapter they have reached or want marked; "question" if they ask something or want something explained; otherwise "note" (a thought or something they liked). ' +
      '"page": the page number they said, as digits, else "". "chapter": the chapter they said, else "". ' +
      '"spoken_book": the words they used for a book\'s name, copied exactly, else "" if they named no book. ' +
      'A page or chapter is not a book name. "book_title": "" if spoken_book is "". Otherwise that book\'s usual published title in its original language and script, so an English book named in Telugu or Hindi letters gets its English title.',
  });
  const intent = ['question', 'bookmark'].includes(data.intent) ? data.intent : 'note';
  const spoken = clip(data.spoken_book, 80).trim();
  const named = spoken && (clip(data.book_title, 80).trim() || spoken);
  return { intent, book_title: matchTitle(named, shelf) ?? matchTitle(spoken, shelf) ?? (named || (intent === 'bookmark' && titleIn(text, shelf)) || ''), page: clip(data.page, 12).replace(/[^\p{N}]/gu, ''), chapter: clip(data.chapter, 60).trim() };
}

// The book a reader named while adding it, by voice or typing; the reader confirms or edits the result.
export async function matchBook(said: string): Promise<{ title: string; author: string }> {
  const s = { type: 'string' };
  const { data } = await chatJSON({
    model: 'sarvam-105b', name: 'match', maxTokens: 200, temperature: 0,
    // "words" comes first so the model writes out what was said before naming a book.
    schema: { type: 'object', additionalProperties: false, required: ['words', 'title', 'author'], properties: { words: s, title: s, author: s } },
    content: `A reader is adding a book to their reading app. They said or typed, in any language: ${quoted(said)}.\n` +
      'Return "words": their words in English letters, with spelling or speech-to-text mistakes fixed, such as "leed" for "lead". ' +
      '"title": the published book whose title those words name, in its original language and script, so an English book named in Telugu or Hindi letters gets its English title; leave out a subtitle unless they said it. ' +
      'The title must be the one their words name, never a different famous book. If you know no book by that name, return their words as the title. ' +
      '"author": the author if you are confident, else "". Return "" for all three if they named no book.',
  });
  const words = clip(data.words, 200).trim(), title = clip(data.title, 80).trim();
  // A title unrelated to the reader's words is a different book the model reached for; their own words are safer.
  const related = !words || !title || matchTitle(words, [title]) || titleIn(words, [title]) || titleIn(title, [words]);
  return related ? { title, author: clip(data.author, 60).trim() } : { title: clip(words, 80), author: '' };
}

const MAX_RECAP_CARDS = 3;

// Cards from what a reader recalls of a book they are partway through or have finished. No page is seen, so no passage.
export const recapCards = (o: { book: Book; said: string; language: Language }) => twice(async () => {
  const s = { type: 'string' };
  const r = await chatJSON({
    model: 'sarvam-105b', name: 'recap', maxTokens: 1200,
    schema: list('cards', { said: s, takeaway: s, tags: { type: 'array', items: s } }),
    content: `You help a reader keep what matters from the book ${quoted(o.book.title)}${o.book.author ? ' by ' + o.book.author : ''}. ` +
      `They told you, in any language, what has stayed with them from it so far: ${quoted(o.said)}.\n` + reasonLine(o.book.reason) +
      `Return "cards": one for each distinct idea they mention, at most ${MAX_RECAP_CARDS}, in the order they said them. Each has "said" (their own words for that idea, copied from what they said, 35 words at most), ` +
      `"takeaway" (one plain sentence to remember, in your own words${writeIn(o.language)}) and "tags" (up to 3 short lowercase words). ` +
      'Use only what they said: add nothing from the book that they did not mention. Return [] if they mention no idea from the book.',
  });
  return (Array.isArray(r.data.cards) ? r.data.cards : []).slice(0, MAX_RECAP_CARDS)
    .map((c: any) => ({
      note: clip(String(c.said ?? '').trim().split(/\s+/).slice(0, 35).join(' '), 320),
      takeaway: clip(c.takeaway, 240).trim(),
      tags: (Array.isArray(c.tags) ? c.tags : []).slice(0, 3).map((t: unknown) => clip(t, 20)),
    }))
    .filter((c: { takeaway: string }) => hasWords(c.takeaway) && isWritten(c.takeaway, o.language));
});

export type Reader = { memories: string[]; books: Book[] };

function aboutReader(r: Reader) {
  const books = r.books.filter((b) => !b.example).slice(0, 12).map((b) => ({
    title: b.title, status: b.finished ? 'finished' : 'reading', remembered: b.cards.slice(0, 3).map((c) => c.takeaway),
  }));
  return `What you know about this friend: ${JSON.stringify(r.memories.slice(0, 40))}. Books on their shelf: ${JSON.stringify(books)}.\n`;
}

// Sees only the reader's own words: asked alongside an answer, the model repeats facts it was given.
export async function learnFrom(said: string, known: string[]): Promise<string[]> {
  const { data } = await chatJSON({
    model: 'sarvam-105b', name: 'learned', maxTokens: 200,
    schema: { type: 'object', properties: { learned: { type: 'array', items: { type: 'string' } } }, required: ['learned'], additionalProperties: false },
    content: `Someone said this to their reading app: ${quoted(said)}.\n` +
      'Return "learned": lasting facts they state about themselves, such as their work, family role, hobbies or interests, each a short English phrase like "Teaches maths to children". ' +
      'Most messages state none: asking about a page, or not understanding it, is not a fact about them. Then return []. At most 2. ' +
      'Never include health, religion, caste, politics, money or other sensitive details. ' +
      `Leave out anything already known, even if worded differently: ${JSON.stringify(known)}.`,
  });
  return (Array.isArray(data.learned) ? data.learned : []).slice(0, 2).map((f: unknown) => clip(f, 140).trim()).filter(Boolean);
}

const ANSWER_PROPS = { answer: { type: 'string' } };

const friend = (language: Language) =>
  `"answer": explain it aloud to them in ${LANGUAGES[language].name}${language === 'en-IN' ? ', in plain words' : ', using its own script and the everyday words friends use, not literary ones, and the respectful form of "you"'}. ` +
  'Talk like a warm friend who has read the page, not a translator: say what it means, then bring it to life with one short example or situation from daily life. ' +
  'If something you know about them, or a book on their shelf, truly fits, connect to it; if nothing fits, do not force it, and never make up facts about them. ' +
  'If you add something that is not on the page, make clear it is your own example, and never claim to have lived it yourself. Do not reveal what happens later in the book. 90 words at most, no lists or symbols, because it will be read aloud. ';

const cleanAnswer = (r: any, language: Language) => {
  const answer = clip(r.answer, 1200).trim();
  if (!isWritten(answer, language)) throw new Error('answer was empty or in the wrong script');
  return { answer };
};

// First question about a page: the answer and the card come from one call.
export const answerPage = (o: { page: Page; question: string; title: string; language: Language; reader: Reader }) => twice(async () => {
  const { page, question, title, language } = o;
  const source = sourceOf(page);
  const schema = { ...CARD_SCHEMA, properties: { ...CARD_SCHEMA.properties, ...ANSWER_PROPS }, required: [...CARD_SCHEMA.required, ...Object.keys(ANSWER_PROPS)] };
  const r = await chatJSON({
    name: 'answer', schema,
    ...seeing(page, cardPrompt({ note: question, title, language, source, ocrText: page.text || null }) +
      `\nThe reader's note above is a question. ${aboutReader(o.reader)}Also return this key. ${friend(language)}` +
      (source === 'note' ? 'You cannot see a page, so answer from what the question says and what you reliably know; if you are not sure, say so.' : '')),
  });
  const card = toCard(source === 'note' ? { ...r.data, passage: '', error: '' } : r.data, question);
  return 'error' in card ? card : { ...card, ...cleanAnswer(r.data, language) };
});

export const answerMore = (o: { book: Book; page: Page; passage: string; turns: Turn[]; question: string; language: Language; reader: Reader }) => twice(async () => {
  const { page, language } = o;
  const r = await chatJSON({
    name: 'followup', schema: { type: 'object', properties: ANSWER_PROPS, required: Object.keys(ANSWER_PROPS), additionalProperties: false },
    ...seeing(page, `You are helping a friend with the book ${quoted(o.book.title)}. ${aboutReader(o.reader)}` +
      `The passage you were discussing: ${quoted(o.passage)}. The talk so far: ${JSON.stringify(o.turns.slice(-6).map(({ q, a }) => ({ q, a })))}.\n` +
      `They now ask: ${quoted(o.question)}.\nReturn only a JSON object with this key. ${friend(language)}` +
      (page.text ? `\n<page>\n${page.text}\n</page>` : '')),
  });
  return cleanAnswer(r.data, language);
});

const list = (key: string, properties: object) => ({
  type: 'object',
  properties: { [key]: { type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } } },
  required: [key],
  additionalProperties: false,
});

async function twice<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (e instanceof FatalError) throw e;
    console.warn('Retrying once:', e instanceof Error ? e.message : e);
    return attempt();
  }
}

const intro = (b: Book) =>
  `A reader saved these cards from the book ${quoted(b.title)}${b.author ? ' by ' + b.author : ''}. Cards as JSON: ` +
  JSON.stringify(b.cards.slice(0, 30).map((c) => ({ page: c.page, passage: c.passage, takeaway: c.takeaway, reader_note: c.note, questions: c.turns.map((t) => t.q) })));

export const makeStory = (b: Book, language: Language) => twice(() => writeStory(b, language));
export const makeSummary = (o: { book: Book; reader: Reader; focus: string; language: Language }) => twice(() => writeSummary(o));
export const makeQuiz = (b: Book, language: Language) => twice(() => writeQuiz(b, language));

// Reading order: by page when every card has a numeric page, otherwise in the order they were saved.
const inReadingOrder = (cards: Book['cards']) => {
  const saved = [...cards].reverse();
  return saved.every((c) => /^\d+$/.test(c.page)) ? saved.sort((a, b) => Number(a.page) - Number(b.page)) : saved;
};

async function writeStory(b: Book, language: Language): Promise<Story> {
  const cards = inReadingOrder(b.cards).slice(-30);
  const mark = b.bookmark && [b.bookmark.chapter && 'chapter ' + b.bookmark.chapter, b.bookmark.page && 'page ' + b.bookmark.page].filter(Boolean).join(', ');
  const r = await chatJSON({
    model: 'sarvam-105b', name: 'story', maxTokens: 3000,
    schema: {
      type: 'object', additionalProperties: false, required: ['title', 'beats', 'next'],
      properties: {
        title: { type: 'string' }, next: { type: 'string' },
        beats: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'cards'], properties: { text: { type: 'string' }, cards: { type: 'array', items: { type: 'integer' } } } } },
      },
    },
    content: `A reader saved these cards while reading the book ${quoted(b.title)}${b.author ? ' by ' + b.author : ''}: lines they marked, their own notes and the questions they asked. Cards, numbered in reading order: ` +
      JSON.stringify(cards.map((c, i) => ({ n: i + 1, page: c.page, passage: c.passage, takeaway: c.takeaway, reader_note: c.note, questions: c.turns.map((t) => t.q) }))) + '\n' +
      (mark ? `They have read up to ${mark}.\n` : '') + reasonLine(b.reason) +
      'Tell them the story of their own reading so far: how their thinking moved through the book, from one card to the next. Connect the dots. Show how a later card echoes, answers, deepens or pushes against an earlier one, and where the book later answered a question they had asked. ' +
      'Speak to them as "you", like a friend retelling the journey ("you started with…", "it came back when…"). Each beat draws on one to three cards and follows from the beat before; do not give every card its own beat or retell cards one by one. ' +
      'Never mention cards or card numbers: speak of pages, lines they marked, their notes and their questions. Weave in their own notes without announcing them. Use only what these cards contain: add nothing from the book that is not on a card, and say nothing about what comes later in the book. Quote at most a few words from the book. ' +
      `Write it${writeIn(language) || ' in English'}. ` +
      'Return only a JSON object with "title" (the thread that runs through their reading, 8 words at most, not the book title), "beats" (3 to 5 objects with "text": two or three plain spoken sentences, 50 words at most, and "cards": the numbers of the cards it draws on), ' +
      'and "next" (one or two sentences, 30 words at most: what to carry forward or watch for as they read on, naming a question of theirs that is still open if there is one).',
  });
  const ids = (ns: unknown) => [...new Set((Array.isArray(ns) ? ns : []).map((n) => cards[Number(n) - 1]?.id).filter(Boolean))].slice(0, 3) as string[];
  const beats = (r.data.beats || []).slice(0, 6)
    .map((s: any) => ({ text: clip(s.text, 500), cards: ids(s.cards) }))
    .filter((s: Story['beats'][number]) => isWritten(s.text, language));
  const title = clip(r.data.title, 100), next = clip(r.data.next, 300);
  if (beats.length < 2 || !isWritten(title, language)) throw new Error('story had no usable beats');
  return { title, beats, next: isWritten(next, language) ? next : '' };
}

async function writeSummary(o: { book: Book; reader: Reader; focus: string; language: Language }): Promise<SummaryPage> {
  const cards = o.book.cards.slice(0, 40);
  const sentences = Math.min(8, Math.max(3, Math.ceil(cards.length * 0.75)));
  const r = await chatJSON({
    model: 'sarvam-105b', name: 'summary', maxTokens: 3000,
    schema: {
      type: 'object', additionalProperties: false, required: ['line', 'passage', 'remember', 'try'],
      properties: {
        line: { type: 'string' }, try: { type: 'string' }, remember: { type: 'array', items: { type: 'string' } },
        passage: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'cards'], properties: { text: { type: 'string' }, cards: { type: 'array', items: { type: 'integer' } } } } },
      },
    },
    content: `A reader saved these cards while reading the book ${quoted(o.book.title)}${o.book.author ? ' by ' + o.book.author : ''}: lines they marked, screenshots they pasted, their own notes and the questions they asked. Cards, numbered: ` +
      JSON.stringify(cards.map((c, i) => ({ n: i + 1, page: c.page, passage: c.passage, takeaway: c.takeaway, reader_note: c.note, questions: c.turns.map((t) => t.q) }))) + '\n' +
      // Other books stay out: given the shelf, the model mixes their ideas into this one.
      `What you know about them: ${JSON.stringify(o.reader.memories.slice(0, 40))}.\n` + reasonLine(o.book.reason) + (o.focus ? `What they want from this summary: ${quoted(o.focus)}.\n` : '') +
      'Write them the book on one page, as they read it, so they remember it. First find the one idea that ties their cards together. Then explain it as one connected short passage, not card by card: a sentence may join several cards, and every sentence follows from the one before. ' +
      'Weave in their own notes as part of the idea, without announcing them. Where they asked a question, explain the point it was about if the cards cover it, otherwise name it as something to look for; do not retell their question. ' +
      'If something you know about them truly fits, connect to it once; never make up facts about them. ' +
      'Use only what these cards contain: do not add ideas from the book, or from anywhere else, that are not on a card. Never mention cards or card numbers. ' +
      `Write it in ${LANGUAGES[o.language].name}${o.language === 'en-IN' ? ', in plain words' : ', using its own script, everyday spoken words and the respectful form of "you"'}, speaking to them as "you". ` +
      `Return a JSON object with "line" (the core idea in one sentence, 15 words at most), "passage" (${sentences} objects, one per sentence, each with "text": one plain spoken sentence, 30 words at most, no lists, symbols or page numbers, and "cards": the "n" of every card it draws on), ` +
      '"remember" (3 things to remember, 8 words at most each, none repeating the line) and "try" (one concrete thing to try this week, one sentence, 25 words at most).',
  });
  const ids = (ns: unknown) => [...new Set((Array.isArray(ns) ? ns : []).filter((n: unknown) => Number.isInteger(n) && cards[(n as number) - 1]))].map((n) => cards[(n as number) - 1].id);
  const ok = (t: string) => isWritten(t, o.language);
  const line = clip(r.data.line, 200).trim(), tried = clip(r.data.try, 300).trim();
  const passage = (Array.isArray(r.data.passage) ? r.data.passage : []).slice(0, 10)
    .map((s: any) => ({ text: clip(s.text, 400).trim(), cards: ids(s.cards) }))
    .filter((s: SummaryPage['passage'][number]) => ok(s.text));
  const remember = (Array.isArray(r.data.remember) ? r.data.remember : []).map((t: unknown) => clip(t, 120).trim()).filter(ok).slice(0, 3);
  if (!ok(line) || passage.length < 2 || !passage.some((s: SummaryPage['passage'][number]) => s.cards.length)) throw new Error('summary had no usable page');
  return { line, passage, remember, try: ok(tried) ? tried : '' };
}

async function writeQuiz(b: Book, language: Language): Promise<Question[]> {
  const r = await chatJSON({
    model: 'sarvam-105b', name: 'quiz',
    schema: list('questions', {
      q: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, answer: { type: 'integer' }, why: { type: 'string' },
    }),
    content: intro(b) + '\n' + reasonLine(b.reason) +
      'Write 3 multiple-choice questions that test whether the reader remembers the ideas on these cards, using only what the cards contain. Ask about the ideas themselves: do not mention cards, passages or page numbers. ' +
      `Write them${writeIn(language) || ' in English'}. ` +
      'Return only a JSON object with "questions", an array of objects with "q", "options" (exactly 4 short strings of similar length, only one of them correct), "answer" (index 0 to 3 of the correct option) and "why" (one sentence that does not refer to options by number or letter).',
  });
  const questions = (r.data.questions || []).slice(0, 5)
    .filter((q: any) => isWritten(String(q.q), language) && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4)
    .map((q: any) => ({ q: clip(q.q, 200), options: q.options.map((o: unknown) => clip(o, 120).trim()), answer: q.answer, why: clip(q.why, 240) }))
    // Answers are graded by their text, so questions and options must be distinct.
    .filter((q: Question, i: number, all: Question[]) => new Set(q.options).size === 4 && q.options.every(hasWords) && all.findIndex((x) => x.q === q.q) === i)
    .map(shuffle);
  if (!questions.length) throw new Error('quiz had no usable questions');
  return questions;
}

// Models favour some answer positions, which readers would learn.
function shuffle(q: Question): Question {
  const order = q.options.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return { ...q, options: order.map((i) => q.options[i]), answer: order.indexOf(q.answer) };
}
