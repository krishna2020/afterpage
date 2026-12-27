import { type Language, writeIn } from './language.ts';

const str = { type: 'string' };

export const CARD_SCHEMA = {
  type: 'object',
  properties: {
    book_title: str,
    author: str,
    page: str,
    passage: str,
    takeaway: str,
    tags: { type: 'array', items: str },
    error: str,
  },
  required: ['book_title', 'author', 'page', 'passage', 'takeaway', 'tags', 'error'],
  additionalProperties: false,
};

export type CardFields = { book_title: string; author: string; page: string; passage: string; takeaway: string; tags: string[] };
type Source = 'photo' | 'text' | 'note';

export const clip = (v: unknown, max: number) => String(v ?? '').slice(0, max);
export const quoted = (s: string) => `"${s.replace(/"/g, "'")}"`;

const SOURCE: Record<Source, string> = {
  photo: 'The attached photo shows a page from their book. ',
  text: 'The text of a page from their book, read from a photo by OCR, is between the <page> tags below. ',
  note: "No page photo is available, so work only from the reader's note. ",
};

// "error" is always present because strict schemas need every key.
// A line that tells the model why the reader chose the book, or nothing.
export const reasonLine = (reason: string) =>
  reason ? `Why the reader chose this book, in their words: ${quoted(reason)}. Where it fits, let it shape what you pick and how you put it; never force it.\n` : '';

export function cardPrompt({ note = '', title = '', ocrText = null as string | null, source = undefined as Source | undefined, language = 'en-IN' as Language, mark = '', reason = '' }) {
  const from = source ?? (ocrText === null ? 'photo' : 'text');
  return 'You help a reader keep what matters from a book. ' + SOURCE[from] +
    `Reader's note on what struck them: ${quoted(note)}. Book title given by the reader: ${quoted(title)}.\n` + reasonLine(reason) +
    'Return only a JSON object with these keys: "book_title" (the reader\'s title if given, else the book\'s title if it is visible on the page, else ""; a chapter or section heading is not the book\'s title), "author" (if you are confident, else ""), "page" (the printed page number if visible, else ""), ' +
    (from === 'note'
      ? '"passage" (always ""), '
      : '"passage" (one or two sentences copied exactly from the page in its own language, 35 words at most, that best match the reader\'s note; with no note choose the most useful idea on the page), ') +
    (mark ? `The reader marked these words on the page by hand: ${quoted(mark)}. Use them as the passage, and make the takeaway about them, using the rest of the page only to understand them. ` : '') +
    `"takeaway" (one plain sentence the reader should remember, in your own words${writeIn(language)}), "tags" (up to 3 short lowercase words), ` +
    (from === 'note'
      ? '"error" (always "").'
      : '"error" ("" normally; if this is not a readable book page, a short sentence saying what is wrong, with the other keys empty).') +
    (from === 'text' ? `\n<page>\n${ocrText}\n</page>` : '');
}

// False for blanks and placeholders such as "...".
export const hasWords = (v: unknown) => /[\p{L}\p{N}]/u.test(String(v ?? ''));

const first35 = (t: string) => {
  const w = t.split(/\s+/);
  return w.length > 35 ? w.slice(0, 35).join(' ') + '…' : t;
};

// Digits, or the roman numerals of a preface; anything else is not a page number.
const pageNumber = (v: unknown) => /^\D{0,6}?(\p{N}{1,5}|[ivxlc]{1,8})$/iu.exec(String(v ?? '').trim())?.[1] ?? '';

// Same field limits as addCard in the prototype.
export function toCard(r: any, note: string): CardFields | { error: string } {
  if (r.error) return { error: clip(r.error, 160) };
  return {
    book_title: clip(r.book_title, 80).trim(),
    author: clip(r.author, 60),
    page: pageNumber(r.page),
    passage: clip(first35(String(r.passage ?? '').trim()), 320),
    takeaway: hasWords(r.takeaway) ? clip(r.takeaway, 240) : note,
    tags: (Array.isArray(r.tags) ? r.tags : []).slice(0, 3).map((t: unknown) => clip(t, 20)),
  };
}

const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];

export const wordCount = (t: string) => t.split(/\s+/).filter(Boolean).length;

// Share of the passage's three-word runs that also occur in the page text: near 1 is a quote, near 0 is invented.
export function overlap(passage: string, pageText: string) {
  const runs = (w: string[]) => w.slice(2).map((_, i) => w.slice(i, i + 3).join(' '));
  const inPage = new Set(runs(words(pageText)));
  const mine = runs(words(passage));
  return mine.length ? mine.filter((r) => inPage.has(r)).length / mine.length : null;
}
