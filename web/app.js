const $ = (id) => document.getElementById(id);
const TABS = ['shelf', 'snap', 'deck', 'story', 'quiz'];
const UNSORTED = 'Unsorted pages';
// Speech to text accepts clips up to 30 seconds.
const MAX_RECORDING_MS = 28_000;

let books = [], memories = [], hasKey = false, currentId = null, photo = null, photoFormat = 'physical', view = 'story';

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter(Boolean));
  return e;
}

async function api(path, { method = 'GET', body } = {}) {
  const isForm = body instanceof FormData;
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: body && !isForm ? { 'Content-Type': 'application/json' } : {},
      body: body && !isForm ? JSON.stringify(body) : body,
    });
  } catch {
    throw new Error('The app could not reach its server. Check your connection.');
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'That did not work. Try again.');
  return res;
}
const apiJSON = async (...a) => (await api(...a)).json();

const current = () => books.find((b) => b.id === currentId) || books[0];

function putBook(book) {
  const i = books.findIndex((b) => b.id === book.id);
  if (i < 0) books.unshift(book);
  else books[i] = book;
}

function select(id) {
  currentId = id;
  $('title').value = current().example || current().title === UNSORTED ? '' : current().title;
  localStorage.setItem('afterpage.book', id);
}

// Runs a slow action from a button: disabled with a busy label, any error shown in `msg`.
// Fixed icon markup, set with innerHTML because `h` builds HTML elements only.
const ICONS = {
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12l16-8-6 16-2.5-6.5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>',
};
const iconButton = (name, label, cls = '') => {
  const b = h('button', { class: `btn icon ${cls}`.trim(), type: 'button', 'aria-label': label, title: label });
  b.innerHTML = ICONS[name];
  return b;
};

async function busy(btn, label, msg, fn) {
  const text = btn.textContent;
  const icon = btn.classList.contains('icon');
  btn.disabled = true;
  if (icon) btn.classList.add('working');
  else btn.textContent = label;
  msg.textContent = '';
  try {
    await fn();
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    btn.disabled = false;
    if (icon) btn.classList.remove('working');
    else btn.textContent = text;
  }
}

/* ---------- routing and book chips ---------- */
function route() {
  const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'shelf';
  for (const t of TABS) $('v-' + t).hidden = t !== tab;
  document.querySelectorAll('.tabs a').forEach((a) => {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  player.stop();
  $('books').hidden = tab === 'shelf';
  render();
  if (tab === 'story') ensureStory();
}

function render() {
  if (!books.length) return;
  $('books').replaceChildren(...books.map((b) =>
    h('button', { class: 'chip', type: 'button', 'aria-pressed': String(b === current()), onclick: () => { player.stop(); select(b.id); render(); if (location.hash === '#story') ensureStory(); } }, `${b.title} (${b.cards.length})`)));
  $('titles').replaceChildren(...books.filter((b) => !b.example).map((b) => h('option', { value: b.title })));
  renderShelf();
  renderDeck();
  renderStory();
  renderQuiz();
}

const bookHead = (b, extra) => [
  h('h2', null, b.title),
  h('div', { class: 'row muted' }, b.author && h('span', null, b.author), b.example && h('span', { class: 'pill' }, 'Example'), extra && h('span', null, extra)),
];

/* ---------- shelf ---------- */
const COVERS = ['#0f5f63', '#7a3e2b', '#3b4a7a', '#6b2f52', '#2f6242', '#6a5518'];
const coverOf = (t) => COVERS[[...t].reduce((n, c) => (n * 31 + c.codePointAt(0)) >>> 0, 7) % COVERS.length];
const markText = (m) => [m.chapter && (/^\d+$/.test(m.chapter) ? 'ch. ' + m.chapter : m.chapter), m.page && 'p. ' + m.page].filter(Boolean).join(', ');

function renderShelf() {
  $('shelf').replaceChildren(...books.map((b) => h('button', {
    class: 'book', type: 'button', style: 'background:' + coverOf(b.title), 'aria-pressed': String(b === current()),
    onclick: () => { select(b.id); location.hash = b.cards.length ? '#deck' : '#snap'; },
  },
  b.bookmark && h('span', { class: 'ribbon' }),
  h('b', null, b.title), h('small', null, b.author),
  h('small', { class: 'foot' }, [b.example ? 'Example' : b.format === 'digital' ? '▢ Digital' : '▤ Printed', b.bookmark && markText(b.bookmark), b.finished && 'Finished'].filter(Boolean).join(' · ')))));
}

/* ---------- add a book ---------- */
// One question per screen. The book is saved when the reader confirms it, so every later step can be skipped.
let prompts = {};
const REASONS = ['Someone recommended it', 'Help with my work', 'Curious about the topic', 'Like the author'];
const DOT = { title: 0, confirm: 0, position: 1, reason: 2, recap: 3, done: 4 };
const flow = {};
const stopRecording = () => { if (recorder) { recorder.discard = true; recorder.rec.stop(); } };

$('addBook').addEventListener('click', () => {
  player.prime(); // inside the tap, so iOS lets each question be read aloud
  Object.assign(flow, { step: 'title', back: [], said: '', match: null, format: 'physical', book: null, position: '', page: '', chip: '', why: '', recap: '', made: [] });
  $('addFlow').showModal();
  showStep();
});
$('flowClose').addEventListener('click', () => $('addFlow').close());
$('flowBack').addEventListener('click', () => { if (flow.back.length) go(flow.back.pop(), false); });
$('addFlow').addEventListener('close', () => { player.stop(); stopRecording(); render(); });

function go(step, remember = true) {
  player.stop();
  stopRecording();
  if (remember) flow.back.push(flow.step);
  flow.step = step;
  showStep();
}

function showStep() {
  const at = DOT[flow.step];
  $('flowBack').style.visibility = flow.back.length ? 'visible' : 'hidden';
  $('flowDots').replaceChildren(...[0, 1, 2, 3, 4].map((i) => h('i', { class: i < at ? 'done' : i === at ? 'on' : '' })));
  $('flowDots').setAttribute('aria-label', `Step ${at + 1} of 5`);
  const msg = h('p', { class: 'msg', role: 'status' });
  $('flowBody').replaceChildren(...STEPS[flow.step](msg).filter(Boolean), msg);
  // With a mouse, typing starts at once; on a touch screen the keyboard stays down until the reader taps a field.
  const field = matchMedia('(pointer: fine)').matches && [...$('flowBody').querySelectorAll('input,textarea')].find((e) => e.offsetParent);
  (field || $('flowBody').querySelector('h2'))?.focus();
  $('flowBody').querySelector('.hear')?.click();
}

// The question, read aloud when the step opens and again on request.
function question(key, msg) {
  const hear = h('button', { class: 'link hear', type: 'button' }, 'Hear it again');
  hear.addEventListener('click', () => (player.owner === hear ? player.stop() : player.start(hear, [`/prompts/${key}/audio`], msg)));
  return [h('h2', { class: 'fq', tabindex: -1 }, prompts[key]), hear];
}

const foot = (left, right) => h('div', { class: 'flowfoot' }, left || h('span'), right);
const skip = (step) => h('button', { class: 'link', type: 'button', onclick: () => go(step) }, 'Skip');
const bigMic = (label) => iconButton('mic', label, 'round big');
const afterReason = () => (['partway', 'finished'].includes(flow.position) ? 'recap' : 'done');

const STEPS = {
  title(msg) {
    const input = h('input', { type: 'text', maxlength: 200, value: flow.said, placeholder: 'Or type the title', 'aria-label': 'Book title', autocomplete: 'off' });
    const live = h('span', { class: 'muted' });
    const mic = bigMic('Say the title');
    const find = h('button', { class: 'btn primary', type: 'button' }, 'Find it');
    const run = () => {
      const said = input.value.trim();
      if (!said) { msg.textContent = 'Say or type the book’s title first.'; return; }
      flow.said = said;
      return busy(find, 'Finding…', msg, async () => {
        flow.match = await apiJSON('/books/match', { method: 'POST', body: { text: said } });
        go('confirm');
      });
    };
    find.addEventListener('click', run);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
    voiceButton(mic, live, msg, (text) => { input.value = text; return run(); });
    return [...question('title', msg), h('div', { class: 'voice' }, mic, live, canRecord && h('span', { class: 'muted' }, 'Say it in any language')), input, foot(null, find)];
  },

  confirm(msg) {
    const m = flow.match;
    const title = h('input', { type: 'text', maxlength: 80, value: m.title, id: 'flowTitle' });
    const author = h('input', { type: 'text', maxlength: 60, value: m.author, id: 'flowAuthor', placeholder: 'Leave empty if unsure' });
    const fields = h('div', { class: 'cards', hidden: true },
      h('div', { class: 'field' }, h('label', { for: 'flowTitle' }, 'Title'), title),
      h('div', { class: 'field' }, h('label', { for: 'flowAuthor' }, 'Author'), author));
    const shown = h('div', { class: 'match' }, h('span', { class: 'cover', style: 'background:' + coverOf(m.title) }),
      h('div', null, h('b', null, m.title), h('div', { class: 'muted' }, m.author || 'Author not known')));
    const edit = h('button', { class: 'link', type: 'button' }, 'Edit title or author');
    edit.addEventListener('click', () => { fields.hidden = false; shown.hidden = true; edit.hidden = true; title.focus(); });
    const kinds = [['physical', 'Paper book'], ['digital', 'E-book']].map(([k, label]) => h('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(flow.format === k),
      onclick: () => { flow.format = k; kinds.forEach((b, i) => b.setAttribute('aria-pressed', String(i === (k === 'physical' ? 0 : 1)))); },
    }, label));
    const add = h('button', { class: 'btn primary', type: 'button' }, 'Yes, add it');
    add.addEventListener('click', () => {
      if (!title.value.trim()) { msg.textContent = 'Give the book a title.'; return; }
      return busy(add, 'Adding…', msg, async () => {
        const { book } = await apiJSON('/books', { method: 'POST', body: { title: title.value, author: author.value, format: flow.format } });
        putBook(book);
        select(book.id);
        flow.book = book;
        flow.back = []; // the book is saved, so the title steps are behind the reader
        go('position', false);
      });
    });
    const retry = h('button', { class: 'link', type: 'button', onclick: () => go(flow.back.pop() ?? 'title', false) }, 'Not it, try again');
    return [...question('confirm', msg), shown, fields,
      h('div', { class: 'row', role: 'group', 'aria-label': 'Kind of book' }, kinds),
      h('p', { class: 'muted', style: 'margin:0' }, m.onShelf ? 'It is already on your shelf. ' : `You said “${flow.said}”. `, edit),
      foot(retry, add)];
  },

  position(msg) {
    const page = h('input', { type: 'text', inputmode: 'numeric', maxlength: 5, value: flow.page, placeholder: 'Page you are on', 'aria-label': 'Page you are on', oninput: () => { flow.page = page.value; } });
    const choices = [['starting', 'Just starting'], ['partway', 'Partway'], ['finished', 'Finished it']].map(([k, label]) => h('button', {
      class: 'choice', type: 'button', 'aria-pressed': String(flow.position === k),
      onclick: () => {
        flow.position = k;
        choices.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === k)));
        page.hidden = k !== 'partway';
        if (k === 'partway') page.focus();
      },
    }, label));
    choices.forEach((b, i) => { b.dataset.k = ['starting', 'partway', 'finished'][i]; });
    page.hidden = flow.position !== 'partway';
    const next = h('button', { class: 'btn primary', type: 'button' }, 'Next');
    next.addEventListener('click', () => {
      if (!flow.position) { msg.textContent = 'Pick one, or skip.'; return; }
      return busy(next, 'Saving…', msg, async () => {
        const { book } = await apiJSON(`/books/${flow.book.id}`, { method: 'PATCH', body: { position: flow.position, page: flow.page } });
        putBook(book);
        flow.book = book;
        go('reason');
      });
    });
    const pass = h('button', { class: 'link', type: 'button', onclick: () => { flow.position = ''; go('reason'); } }, 'Skip');
    return [...question('position', msg), h('div', { class: 'choices', role: 'group', 'aria-label': 'Where you are' }, choices), page, foot(pass, next)];
  },

  reason(msg) {
    const why = h('textarea', { maxlength: 300, placeholder: 'Or in your own words', 'aria-label': 'Why you chose it', oninput: () => { flow.why = why.value; } });
    why.value = flow.why;
    const chips = REASONS.map((r) => h('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(flow.chip === r),
      onclick: () => { flow.chip = flow.chip === r ? '' : r; chips.forEach((c) => c.setAttribute('aria-pressed', String(c.textContent === flow.chip))); },
    }, r));
    const live = h('span', { class: 'muted' });
    const mic = iconButton('mic', 'Say why', 'round');
    voiceButton(mic, live, msg, (text) => { why.value = flow.why = (why.value.trimEnd() + ' ' + text).trim().slice(0, 300); });
    const next = h('button', { class: 'btn primary', type: 'button' }, 'Next');
    next.addEventListener('click', () => {
      const reason = [flow.chip, flow.why.trim()].filter(Boolean).join('. ');
      if (!reason) { msg.textContent = 'Pick one or say why, or skip.'; return; }
      return busy(next, 'Saving…', msg, async () => {
        const { book } = await apiJSON(`/books/${flow.book.id}`, { method: 'PATCH', body: { reason } });
        putBook(book);
        flow.book = book;
        go(afterReason());
      });
    });
    return [...question('reason', msg), h('div', { class: 'row', role: 'group', 'aria-label': 'Reasons' }, chips),
      h('div', { class: 'saybox' }, why, mic), live, foot(skip(afterReason()), next)];
  },

  recap(msg) {
    const text = h('textarea', { maxlength: 2000, placeholder: 'Or type it here', 'aria-label': 'What has stayed with you', oninput: () => { flow.recap = text.value; } });
    text.value = flow.recap;
    const live = h('span', { class: 'muted' });
    const mic = bigMic('Say what has stayed with you');
    voiceButton(mic, live, msg, (said) => { text.value = flow.recap = (text.value.trimEnd() + ' ' + said).trim().slice(0, 2000); });
    const make = h('button', { class: 'btn primary', type: 'button' }, 'Make my cards');
    make.addEventListener('click', () => {
      if (!flow.recap.trim()) { msg.textContent = 'Say or type what has stayed with you, or skip.'; return; }
      return busy(make, 'Making cards…', msg, async () => {
        const r = await apiJSON(`/books/${flow.book.id}/recap`, { method: 'POST', body: { text: flow.recap } });
        putBook(r.book);
        flow.book = r.book;
        flow.made = r.cardIds;
        flow.back = []; // the cards are saved
        go('done', false);
      });
    });
    return [...question('recap', msg), h('div', { class: 'voice' }, mic, live, canRecord && h('span', { class: 'muted' }, 'Tap to talk, tap again to stop. Talk again to add more.')),
      text, foot(skip('done'), make)];
  },

  done() {
    const b = books.find((x) => x.id === flow.book.id) || flow.book;
    const made = flow.made.map((id) => b.cards.find((c) => c.id === id)).filter(Boolean);
    const where = b.finished ? 'Finished' : b.bookmark && markText(b.bookmark) ? 'Bookmarked at ' + markText(b.bookmark) : flow.position === 'starting' ? 'Just starting' : '';
    const close = (hash) => { $('addFlow').close(); select(b.id); if (hash) location.hash = hash; };
    const line = [where, made.length && `${made.length} ${made.length === 1 ? 'card' : 'cards'} from your recap`].filter(Boolean).join(' · ');
    const snap = (cls) => h('button', { class: cls, type: 'button', onclick: () => close('#snap') }, 'Snap a page');
    const ready = b.cards.length >= 2;
    return [
      h('h2', { class: 'fq', tabindex: -1 }, `${b.title} is on your shelf`),
      line && h('p', { class: 'muted', style: 'margin:0' }, line),
      ...made.map((c) => h('div', { class: 'card' }, h('small', { class: 'muted' }, 'From your recap'), h('p', { class: 'take' }, c.takeaway))),
      ready
        ? h('p', { class: 'muted', style: 'margin:0' }, b.reason ? 'Your summary is written with why you chose this book in mind.' : 'Your summary pulls these cards together.')
        : h('p', { class: 'tip' }, 'Snap pages or say what strikes you as you read. Once you have two cards, your summary is ready under Story.'),
      ready
        ? foot(snap('link'), h('button', { class: 'btn primary', type: 'button', onclick: () => openSummary(b) }, 'See my summary'))
        : foot(h('button', { class: 'link', type: 'button', onclick: () => close('') }, 'Go to shelf'), snap('btn primary')),
    ];
  },
};

// Lands on Story > Summary for a book and writes the summary if it has none yet.
async function openSummary(b) {
  $('addFlow').close();
  select(b.id);
  view = 'summary';
  if (location.hash === '#story') route();
  else {
    const shown = new Promise((ok) => addEventListener('hashchange', ok, { once: true }));
    location.hash = '#story';
    await shown;
  }
  if (current().id === b.id && !current().summary) $('writeSummary')?.click();
}

/* ---------- snap ---------- */
// Shrinks the photo before upload; browsers also apply its rotation here.
async function shrink(file) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(1, 1500 / Math.max(bmp.width, bmp.height));
  const c = h('canvas', { width: Math.round(bmp.width * s), height: Math.round(bmp.height * s) });
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('encode'))), 'image/jpeg', 0.85));
}

// "Add" waits while a photo is being shrunk or a voice note is being written down.
let pending = 0;
let writingSummary = false;
const lockSummary = () => {
  const w = $('writeSummary');
  if (w) w.disabled = pending > 0 || writingSummary || w.dataset.few === '1';
};
const hold = (d) => {
  pending += d;
  $('add').disabled = pending > 0 || sending;
  if (batch.length) $('mic').disabled = true;
  lockSummary();
};

// Pages picked together are read one after another, each through the same path as a single snap.
const MAX_BATCH = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024; // larger files are too slow to decode on a phone
const NOTE_HINT = $('note').placeholder;
let batch = []; // { blob, format, url, state: 'waiting' | 'reading' | 'done' | 'failed', error }

function renderBatch() {
  $('batch').hidden = !batch.length;
  $('batch').replaceChildren(...batch.map((p, i) => h('figure', { class: 'b-' + p.state, title: p.error || '' },
    h('img', { src: p.url, alt: `Page ${i + 1}` }),
    h('figcaption', null, { waiting: String(i + 1), reading: '…', done: '✓', failed: '!' }[p.state]),
    !sending && h('button', { class: 'rm', type: 'button', 'aria-label': `Remove page ${i + 1}`, onclick: () => removePage(i) }, '×'))));
  const many = batch.length > 0;
  $('note').disabled = many || sending;
  $('note').placeholder = many ? 'With several pages, each page’s marked lines or key idea become cards. To ask about a page, snap it on its own.' : NOTE_HINT;
  $('mic').disabled = many || sending;
}

// Shows what is picked: one photo as a preview (it can carry a note), two or more as a strip of pages.
function showPicks(list) {
  for (const p of batch) URL.revokeObjectURL(p.url);
  batch = [];
  if (list.length === 1) {
    setPhoto(list[0].blob);
    photoFormat = list[0].format;
  } else {
    setPhoto(null);
    batch = list.map((p) => ({ blob: p.blob, format: p.format, url: URL.createObjectURL(p.blob), state: p.state === 'failed' ? 'failed' : 'waiting', error: p.error || '' }));
    // A batch has no note, so a voice note still being recorded for Snap is dropped.
    if (batch.length && recorder?.btn === $('mic')) { recorder.discard = true; recorder.rec.stop(); }
    if (batch.length) $('pickLabel').textContent = batch.length < MAX_BATCH ? `${batch.length} pages added. Tap to add more (up to ${MAX_BATCH}).` : `${MAX_BATCH} pages added, the most at once.`;
  }
  renderBatch();
}

const picked = () => (photo ? [{ blob: photo, format: photoFormat }] : batch.filter((p) => p.state !== 'done'));
const removePage = (i) => showPicks(batch.filter((_, k) => k !== i));

function setPhoto(blob) {
  if ($('preview').src) URL.revokeObjectURL($('preview').src);
  photo = blob;
  $('preview').hidden = !blob;
  if (blob) $('preview').src = URL.createObjectURL(blob);
  else $('preview').removeAttribute('src');
  $('pickLabel').textContent = blob ? 'Page photo added. Tap to add more pages.' : 'Take or choose a photo of the page';
}

// New photos join the ones already picked; picks are handled in order, shrunk one at a time so a phone never holds them all decoded.
let pickQueue = Promise.resolve();
const usePhotos = (files, format) => (pickQueue = pickQueue.then(() => addPhotos(files, format)));
async function addPhotos(files, format) {
  const images = files.filter((f) => f.type.startsWith('image/') || !f.type);
  const fit = images.filter((f) => f.size <= MAX_FILE_BYTES);
  const notes = [];
  if (!images.length) notes.push('Those files are not images.');
  if (fit.length < images.length) notes.push(`${images.length - fit.length} photo${images.length - fit.length > 1 ? 's were' : ' was'} over 25 MB and left out.`);
  const room = MAX_BATCH - picked().length;
  if (fit.length > room) notes.push(room > 0 ? `Only ${room} more page${room > 1 ? 's fit' : ' fits'} (${MAX_BATCH} at most); snap the rest next.` : `${MAX_BATCH} pages are already picked; send them first.`);
  const chosen = fit.slice(0, Math.max(0, room));
  $('snapMsg').textContent = '';
  if (chosen.length) {
    hold(1);
    const label = $('pickLabel').textContent;
    try {
      const added = [];
      for (const [i, f] of chosen.entries()) {
        $('pickLabel').textContent = chosen.length > 1 ? `Getting page ${i + 1} of ${chosen.length} ready…` : 'Getting the photo ready…';
        try { added.push({ blob: await shrink(f), format }); } catch { notes.push(chosen.length > 1 ? `Photo ${i + 1} could not be read and was left out.` : 'That image could not be read. Try a JPEG or PNG photo.'); }
      }
      if (added.length) showPicks([...picked(), ...added]);
      else $('pickLabel').textContent = label;
    } finally {
      hold(-1);
    }
  }
  $('snapMsg').textContent = notes.join(' ');
}

$('photo').addEventListener('change', (e) => {
  const files = [...e.target.files];
  if (files.length) usePhotos(files, 'physical');
  e.target.value = '';
});

addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length || sending || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  location.hash = '#snap';
  usePhotos(files, 'digital');
});

async function talk(text, title, photo = null, format = photoFormat) {
  const form = new FormData();
  if (photo) { form.append('photo', photo, 'page.jpg'); form.append('format', format); }
  form.append('text', text);
  form.append('title', title);
  const r = await apiJSON('/talk', { method: 'POST', body: form });
  putBook(r.book);
  memories = r.memories || memories;
  return r;
}

// Keeps the form as sent until the reply arrives, so clearing it afterwards loses nothing.
let sending = false;
async function captureLocked(fn) {
  const lock = (on) => { sending = on; for (const id of ['photo', 'note', 'title', 'mic']) $(id).disabled = on; };
  lock(true);
  try { return await fn(); } finally { lock(false); renderBatch(); }
}

let stopAfterPage = false;
$('stopBatch').addEventListener('click', () => { stopAfterPage = true; $('stopBatch').disabled = true; });

// Failed pages stay picked so Go tries them again; pages read fine are cleared.
async function sendBatch() {
  const todo = batch.filter((p) => p.state !== 'done');
  let title = $('title').value.trim();
  let last = null, failed = 0;
  stopAfterPage = false;
  $('stopBatch').hidden = false;
  $('stopBatch').disabled = false;
  $('add').disabled = true;
  $('snapMsg').textContent = '';
  try {
    await captureLocked(async () => {
      for (const [i, p] of todo.entries()) {
        if (stopAfterPage) break;
        $('add').textContent = `Reading page ${i + 1} of ${todo.length}…`;
        p.state = 'reading';
        renderBatch();
        try {
          const r = await talk('', title, p.blob, p.format);
          p.state = 'done';
          last = r;
          // Later pages rarely show the title, so they follow the book found on an earlier page.
          if (!title && r.book.title !== UNSORTED) title = r.book.title;
        } catch (e) {
          p.state = 'failed';
          p.error = e.message;
          failed++;
        }
        renderBatch();
      }
    });
  } finally {
    $('add').textContent = 'Go';
    $('add').disabled = pending > 0 || sending;
    $('stopBatch').hidden = true;
  }
  const read = batch.filter((p) => p.state === 'done').length;
  const failedPage = batch.findIndex((p) => p.state === 'failed');
  const parts = [`${read} page${read === 1 ? '' : 's'} added.`];
  if (failed) parts.push(`${failed} could not be read (page ${failedPage + 1}: ${batch[failedPage].error})`);
  const left = batch.filter((p) => p.state !== 'done');
  // A batch sends no note, so whatever was typed before it must not ride along with a retry or the next snap.
  $('note').value = '';
  showPicks(left);
  if (left.length) $('pickLabel').textContent = `${left.length} page${left.length > 1 ? 's' : ''} not added yet. Tap Go to try again, or tap here to add more.`;
  if (last) select(last.book.id);
  // With pages left over the reader stays on Snap to see why; otherwise the new cards are shown.
  if (left.length || !last) { $('snapMsg').textContent = parts.join(' '); render(); return; }
  location.hash = '#deck';
  render();
}

$('add').addEventListener('click', () => {
  if (sending) return;
  if (batch.length) { player.prime(); return sendBatch(); }
  if (!photo && !$('note').value.trim()) {
    $('snapMsg').textContent = 'Add a photo of the page, or say something first.';
    return;
  }
  player.prime();
  return busy($('add'), photo ? 'Reading the page…' : 'Thinking…', $('snapMsg'), async () => {
    const r = await captureLocked(() => talk($('note').value, $('title').value, photo));
    select(r.book.id);
    setPhoto(null);
    $('note').value = '';
    if (r.kind === 'bookmark') {
      $('snapMsg').textContent = '';
      location.hash = '#shelf';
      $('shelfMsg').textContent = `Bookmarked ${r.book.title}: ${markText(r.book.bookmark)}.`;
      return;
    }
    // Changing tab stops the player, so wait for that before the answer starts playing.
    const shown = location.hash === '#deck' || new Promise((ok) => addEventListener('hashchange', ok, { once: true }));
    location.hash = '#deck';
    render();
    await shown;
    if (r.kind === 'answer' || r.book.title === UNSORTED) openCard(r.cardId, r.kind === 'answer');
  });
});

/* ---------- voice note ---------- */
const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
let recorder = null;

// One button that starts and stops a recording, then hands over what was said.
function voiceButton(btn, live, msg, onText) {
  btn.hidden = !canRecord;
  const icon = btn.classList.contains('icon');
  const idle = icon ? btn.innerHTML : btn.textContent;
  const idleLabel = btn.getAttribute('aria-label');
  const show = (recording) => {
    if (!icon) btn.textContent = recording ? 'Stop and use this' : idle;
    else {
      btn.innerHTML = recording ? ICONS.stop : idle;
      btn.setAttribute('aria-label', recording ? 'Stop and use this' : idleLabel);
      btn.title = btn.getAttribute('aria-label');
    }
  };
  btn.addEventListener('click', async () => {
    if (recorder) { if (recorder.btn === btn) recorder.rec.stop(); return; }
    player.stop();
    player.prime();
    msg.textContent = '';
    btn.disabled = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      msg.textContent = 'The microphone is not available, so type it instead.';
      return;
    } finally {
      btn.disabled = false;
    }
    // The reader left while the microphone was starting, or picked a batch that takes no note, so this recording is dropped.
    if (!btn.isConnected || !btn.offsetParent || (btn === $('mic') && batch.length)) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const chunks = [];
    const rec = new MediaRecorder(stream);
    const mine = recorder = { rec, btn, discard: false };
    const started = Date.now();
    const tick = () => { live.textContent = `Listening, ${Math.max(0, Math.ceil((MAX_RECORDING_MS - (Date.now() - started)) / 1000))}s left`; };
    tick();
    const ticker = setInterval(tick, 500);
    const limit = setTimeout(() => rec.stop(), MAX_RECORDING_MS);
    show(true);
    btn.classList.add('recording');
    hold(1);
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = async () => {
      clearInterval(ticker);
      clearTimeout(limit);
      stream.getTracks().forEach((t) => t.stop());
      recorder = null;
      btn.classList.remove('recording');
      show(false);
      if (mine.discard) { live.textContent = ''; hold(-1); return; }
      live.textContent = 'Writing down what you said…';
      btn.disabled = true;
      try {
        const form = new FormData();
        form.append('audio', new Blob(chunks, { type: rec.mimeType }), 'note');
        const { text } = await apiJSON('/transcribe', { method: 'POST', body: form });
        if (text) await onText(text);
        else msg.textContent = 'No speech was heard. Try again closer to the microphone.';
      } catch (e) {
        msg.textContent = e.message;
      } finally {
        live.textContent = '';
        btn.disabled = false;
        hold(-1);
      }
    };
    rec.start();
  });
}

voiceButton($('mic'), $('live'), $('snapMsg'), (text) => { if (batch.length) return; $('note').value = ($('note').value.trimEnd() + ' ' + text).trim(); });
voiceButton($('markMic'), $('markLive'), $('shelfMsg'), async (text) => {
  const b = current();
  const r = await talk(text, b.example || b.title === UNSORTED ? '' : b.title);
  select(r.book.id);
  render();
  $('shelfMsg').textContent = r.kind === 'bookmark' ? `Bookmarked ${r.book.title}: ${markText(r.book.bookmark)}.` : `Saved to ${r.book.title}.`;
  if (r.kind === 'answer') openCard(r.cardId, true);
});

/* ---------- deck ---------- */
const pageLabel = (p) => (/^\d+$/.test(p) ? 'p. ' + p : p);

const findCard = (id) => {
  for (const b of books) for (const c of b.cards) if (c.id === id) return { b, c };
  return {};
};

function openCard(id, playAnswer = false) {
  const { b, c } = findCard(id);
  if (!c) return;
  const msg = h('p', { class: 'msg', role: 'status' });
  const turn = (t, i) => {
    const btn = h('button', { class: 'btn small', type: 'button', onclick: () => listen() }, 'Hear the answer');
    const listen = () => (player.owner === btn ? player.stop() : player.start(btn, [`/cards/${c.id}/answers/${i}/audio`], msg));
    const el = h('div', { class: 'turn' }, h('div', { class: 'qrow' }, h('p', { class: 'q0' }, t.q), btn), h('p', { lang: t.language }, t.a));
    el.listen = listen;
    return el;
  };
  const turns = c.turns.map(turn);
  const input = h('input', { type: 'text', 'aria-label': 'Ask about this page', placeholder: turns.length ? 'Type a follow-up, in any language' : 'Type a question, in any language', maxlength: 1000 });
  const send = iconButton('send', 'Send', 'inside');
  send.onclick = () => askTyped();
  const mic = iconButton('mic', 'Ask by voice', 'round');
  const live = h('span', { class: 'muted' });
  const ask = (question) => {
    if (!question.trim()) return;
    player.stop();
    player.prime();
    input.disabled = mic.disabled = true;
    return busy(send, 'Thinking…', msg, async () => {
      const r = await apiJSON(`/cards/${c.id}/ask`, { method: 'POST', body: { question } });
      putBook(r.book);
      memories = r.memories;
      render();
      if ($('detail').open && $('detail').dataset.card === c.id) openCard(c.id, true);
    }).finally(() => { input.disabled = mic.disabled = false; });
  };
  // The microphone is off while an answer or a transcript is on its way: one question at a time.
  const askTyped = () => { if (!recorder && !mic.disabled) ask(input.value); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') askTyped(); });
  voiceButton(mic, live, msg, (text) => { input.value = text; return ask(text); });

  const move = async (title) => {
    try {
      const r = await apiJSON(`/cards/${c.id}/move`, { method: 'POST', body: { title } });
      books = r.books;
      select(r.bookId);
      $('detail').close();
      render();
    } catch (e) { msg.textContent = e.message; }
  };
  const unsorted = b.title === UNSORTED;
  const others = books.filter((x) => !x.example && x !== b && x.title !== UNSORTED);
  const mover = b.example ? null : h('div', { class: 'field' },
    h('label', { for: 'moveTo' }, unsorted ? 'Which book is this from?' : 'Move to another book'),
    h('select', { id: 'moveTo', onchange: (e) => {
      const title = e.target.value === '+' ? prompt('Book title')?.trim() : e.target.value;
      e.target.value = '';
      if (title) move(title);
    } }, h('option', { value: '' }, 'Choose a book'), others.map((x) => h('option', { value: x.title }, x.title)), h('option', { value: '+' }, 'A new book…')));

  $('detailBody').replaceChildren(...[
    unsorted && mover,
    c.thumb && h('img', { src: `/api/cards/${c.id}/photo`, alt: 'Photo of the page' }),
    c.passage && h('p', { class: 'passage' }, h('mark', null, c.passage)),
    h('p', { class: 'take' }, c.takeaway),
    c.note && h('p', { class: 'muted', style: 'margin:0' }, 'Your note: ' + c.note),
    ...turns,
    !b.example && h('div', { class: 'detailask' }, h('div', { class: 'askbox' }, input, send), mic),
    live, msg,
    !unsorted && mover,
    h('button', { class: 'btn', type: 'button', onclick: () => $('detail').close() }, 'Close'),
  ].filter(Boolean));
  $('detail').dataset.card = c.id;
  if (!$('detail').open) {
    $('detail').showModal();
    api(`/cards/${c.id}/open`, { method: 'POST' }).catch(() => {});
  }
  if (playAnswer && turns.length) {
    const show = () => turns.at(-1).scrollIntoView({ block: 'center' });
    show();
    $('detailBody').querySelector('img')?.addEventListener('load', show, { once: true });
    turns.at(-1).listen();
  }
}
$('detailClose').addEventListener('click', () => $('detail').close());
// A tap on the dimmed area outside the card closes it; a drag that starts inside the card does not.
let downOutside = false;
const outside = (e) => {
  const r = $('detail').getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};
$('detail').addEventListener('pointerdown', (e) => { downOutside = e.target === $('detail') && outside(e); });
$('detail').addEventListener('click', (e) => { if (downOutside && e.target === $('detail') && outside(e)) $('detail').close(); downOutside = false; });
$('detail').addEventListener('close', () => { player.stop(); if (recorder) { recorder.discard = true; recorder.rec.stop(); } });

function renderDeck() {
  const b = current();
  const rename = h('button', { class: 'link', type: 'button', onclick: async () => {
    const title = prompt('Book title', b.title)?.trim();
    if (!title || title === b.title) return;
    try {
      putBook((await apiJSON(`/books/${b.id}`, { method: 'PATCH', body: { title } })).book);
      if ($('title').value === b.title) $('title').value = title;
      render();
    } catch (e) { alert(e.message); }
  } }, 'Rename');
  const finish = h('button', { class: 'link', type: 'button', onclick: async () => {
    try {
      putBook((await apiJSON(`/books/${b.id}`, { method: 'PATCH', body: { finished: !b.finished } })).book);
      render();
    } catch (e) { alert(e.message); }
  } }, b.finished ? 'Mark as still reading' : 'Mark as finished');
  const cards = b.cards.map((c) => {
    const rm = h('button', { class: 'link', type: 'button', onclick: async () => {
      if (!rm.dataset.sure) { rm.dataset.sure = '1'; rm.textContent = 'Tap again to remove'; return; }
      rm.disabled = true;
      try {
        putBook((await apiJSON(`/cards/${c.id}`, { method: 'DELETE' })).book);
        render();
      } catch (e) { rm.disabled = false; rm.textContent = e.message; }
    } }, 'Remove');
    return h('article', { class: 'card' },
      h('button', { class: 'open', type: 'button', 'aria-label': 'Open card: ' + c.takeaway, onclick: () => openCard(c.id) },
        c.passage && h('span', { class: 'passage' }, h('mark', null, c.passage)),
        h('span', { class: 'take' }, c.takeaway)),
      h('div', { class: 'meta' },
        c.thumb && h('img', { src: c.thumb, alt: '' }),
        c.page && pageLabel(c.page), c.turns.length > 0 && h('span', { class: 'pill' }, c.turns.length === 1 ? '1 question' : c.turns.length + ' questions'), c.tags.map((t) => h('span', { class: 'tag' }, t)), rm));
  });
  $('deck').replaceChildren(
    h('div', { class: 'head' }, bookHead(b, `${b.cards.length} ${b.cards.length === 1 ? 'card' : 'cards'}`), !b.example && b.title !== UNSORTED && h('div', { class: 'row' }, rename, finish)),
    ...(b.example ? [h('p', { class: 'muted', style: 'margin:0' }, 'Example cards, paraphrased from Meditations. Snap a page to start your own deck.')] : []),
    ...(b.cards.length ? cards : [h('p', { class: 'muted' }, 'No cards yet. Snap a page to add the first one.')]),
  );
}

/* ---------- story ---------- */

const player = (() => {
  // A short silent clip: playing it inside a tap lets iOS play the real audio after it has loaded.
  const SILENCE = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
  const audio = new Audio();
  let run = 0, owner = null;
  const clip = async (path) => (await api(path)).blob();
  const prime = () => { if (!owner) { audio.src = SILENCE; audio.play().catch(() => {}); } };
  const stop = () => {
    if (!owner) return;
    run++;
    owner.textContent = owner.dataset.idle;
    owner = null;
    audio.pause();
  };
  return {
    prime,
    stop,
    get owner() { return owner; },
    // Plays the clips in order. `btn` shows Stop meanwhile; `onClip` is told which one is playing.
    async start(btn, paths, msg, onClip = () => {}) {
      stop();
      prime();
      const mine = ++run;
      owner = btn;
      btn.dataset.idle ??= btn.textContent;
      btn.textContent = 'Stop';
      msg.textContent = '';
      try {
        let next = clip(paths[0]);
        for (let i = 0; i < paths.length; i++) {
          const blob = await next;
          if (run !== mine) return;
          if (i + 1 < paths.length) {
            next = clip(paths[i + 1]);
            next.catch(() => {}); // reported when awaited on the next pass
          }
          const url = URL.createObjectURL(blob);
          try {
            onClip(i);
            audio.src = url;
            const ended = new Promise((ok, no) => {
              audio.onended = ok;
              audio.onpause = () => { if (run !== mine) ok(); };
              audio.onerror = () => no(new Error('The narration could not be played.'));
            });
            await audio.play();
            await ended;
          } finally {
            URL.revokeObjectURL(url);
          }
          if (run !== mine) return;
        }
      } catch (e) {
        if (run === mine) msg.textContent = e.message;
      }
      if (run === mine) stop();
    },
  };
})();

// The server writes stories as cards come in; this fetches the latest, or waits for it.
async function ensureStory() {
  const b = current();
  if (view === 'summary' || b.story || b.cards.length < 2 || b.example) return;
  $('storyMsg').textContent = 'Writing your story…';
  try {
    putBook((await apiJSON(`/books/${b.id}/story`, { method: 'POST', body: { ifMissing: true } })).book);
    if (current().id === b.id) render();
  } catch (e) {
    if (current().id === b.id) $('storyMsg').textContent = e.message;
  }
}

function setView(v) {
  view = v;
  player.stop();
  renderStory();
  if (v !== 'summary') ensureStory();
  if (v === 'collage') api(`/books/${current().id}/collage`, { method: 'POST' }).catch(() => {});
}
$('asStory').addEventListener('click', () => setView('story'));
$('asCollage').addEventListener('click', () => setView('collage'));
$('asSummary').addEventListener('click', () => setView('summary'));

function renderCollage(b) {
  const tile = (c, cls, ...kids) => h('button', { class: 'tile ' + cls, type: 'button', 'data-card': c.id, onclick: () => openCard(c.id) }, kids);
  $('collage').replaceChildren(...b.cards.flatMap((c) => [
    c.passage && tile(c, 'quote', c.passage),
    tile(c, '', c.thumb && h('img', { src: c.thumb, alt: '' }), h('span', null, c.takeaway), c.page && h('small', { class: 'muted' }, pageLabel(c.page))),
    c.turns[0] && tile(c, 'ask', h('small', null, 'You asked'), h('span', null, c.turns[0].q)),
  ].filter(Boolean)));
}

/* ---------- summary ---------- */
// Cards in the order the passage first cites them, which is their footnote number.
const cited = (b) => [...new Set(b.summary.passage.flatMap((p) => p.cards))].map((id) => b.cards.find((c) => c.id === id)).filter(Boolean);
const kindOf = (c) => (c.passage ? 'marked line' : c.turns[0] ? 'your question' : c.thumb ? 'photo' : c.note ? 'your note' : 'card');

// The parts narration reads in turn: the core line, the passage, the things to remember, the thing to try.
function onePage(b) {
  const s = b.summary, num = new Map(cited(b).map((c, i) => [c.id, i + 1]));
  const mark = (id) => num.has(id) && h('button', { class: 'fn', type: 'button', lang: 'en', 'aria-label': `Open card ${num.get(id)}`, onclick: () => openCard(id) }, String(num.get(id)));
  return [
    h('div', { class: 'line' }, h('small', { class: 'kicker', lang: 'en' }, 'In one line'), h('p', null, h('span', null, s.line))),
    h('p', { class: 'passage-text' }, s.passage.flatMap((p) => [p.text, ...p.cards.map(mark), ' '])),
    s.remember.length > 0 && h('div', { class: 'remember' }, h('b', { lang: 'en' }, `${s.remember.length} things to remember`), h('ol', null, s.remember.map((t) => h('li', null, t)))),
    s.try && h('div', { class: 'try' }, h('b', { lang: 'en' }, 'Try this week'), h('p', null, s.try)),
  ].filter(Boolean);
}

const footnotes = (b) => h('ol', { class: 'notes', lang: 'en' }, cited(b).map((c) =>
  h('li', null, h('button', { type: 'button', onclick: () => openCard(c.id), title: c.takeaway }, [c.page && pageLabel(c.page), kindOf(c)].filter(Boolean).join(' · ')))));

// A summary focus recording whose voice button is gone or out of sight cannot be stopped by the reader, so it is finished now.
function finishHiddenRecording() {
  if (recorder?.btn.dataset.summary && (!recorder.btn.isConnected || view !== 'summary' || $('v-story').hidden)) recorder.rec.stop();
}

const focusOf = {}; // what the reader typed or said to focus on, by book, kept across redraws

function renderSummary(b, ctl) {
  const box = $('summary'), msg = $('storyMsg');
  msg.textContent = '';
  if (b.title === UNSORTED) {
    box.replaceChildren(h('p', { class: 'muted', style: 'margin:0' }, 'Move these pages to their books first, then each book gets its own summary.'));
    return;
  }
  if (b.cards.length < 2 && !b.summary) {
    box.replaceChildren(h('p', { class: 'muted', style: 'margin:0' }, 'Save at least two cards from this book: mark lines and snap the page, paste a screenshot, or ask about a page. Then write its summary.'));
    return;
  }
  const parts = b.summary ? onePage(b) : [];
  const focus = h('input', { type: 'text', id: 'summaryFocus', maxlength: 500, value: focusOf[b.id] ?? b.summary?.focus ?? '',
    placeholder: 'Optional: what to focus on, e.g. using it with my team', oninput: () => { focusOf[b.id] = focus.value; } });
  const live = h('span', { class: 'muted' });
  const mic = h('button', { class: 'btn', type: 'button' }, 'Say it');
  mic.dataset.summary = '1';
  // Goes to whichever focus field is on screen when the words arrive, since a redraw replaces this one.
  voiceButton(mic, live, msg, (text) => {
    focusOf[b.id] = ((focusOf[b.id] ?? b.summary?.focus ?? '').trimEnd() + ' ' + text).trim().slice(0, 500);
    if (current().id === b.id && $('summaryFocus')) $('summaryFocus').value = focusOf[b.id];
  });
  const ask = h('div', { class: 'field' }, h('label', { for: 'summaryFocus' }, 'Anything to focus on?'), h('div', { class: 'detailask' }, focus, mic), live);
  box.replaceChildren(...[
    b.summary && !b.summaryCurrent && h('p', { class: 'muted', style: 'margin:0' }, 'Your cards changed after this was written. Write it again to include them.'),
    b.summary && h('article', { class: 'onepage', lang: b.summary.language }, parts, footnotes(b)),
    ask,
  ].filter(Boolean));
  const write = h('button', { class: 'btn' + (b.summary && b.summaryCurrent ? '' : ' primary'), type: 'button', id: 'writeSummary', 'data-few': b.cards.length < 2 ? '1' : '0', disabled: pending > 0 || writingSummary || b.cards.length < 2, onclick: async () => {
    player.stop();
    writingSummary = true;
    try {
      await busy(write, 'Writing…', msg, async () => {
        putBook((await apiJSON(`/books/${b.id}/summary`, { method: 'POST', body: { focus: focus.value } })).book);
      });
    } finally {
      writingSummary = false;
    }
    if (current().id === b.id && view === 'summary' && !msg.textContent) renderStory();
    else lockSummary();
  } }, b.summary ? 'Write it again' : 'Write my summary');
  if (b.summary) {
    const play = h('button', { class: 'btn primary', type: 'button', onclick: () => {
      if (player.owner === play) return player.stop();
      return player.start(play, parts.map((_, i) => `/books/${b.id}/summary/${i}/audio`), msg, (i) => {
        parts[0].parentElement.classList.add('playing');
        parts.forEach((p, k) => p.classList.toggle('now', k === i));
        parts[i]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }).finally(() => {
        if (player.owner === play) return;
        parts[0].parentElement.classList.remove('playing');
        parts.forEach((p) => p.classList.remove('now'));
      });
    } }, 'Play the summary');
    ctl.push(play);
  }
  ctl.push(write);
}

// Where in the book a beat sits, from the pages of the cards it draws on.
function pagesOf(cards) {
  const pages = [...new Set(cards.map((c) => c.page).filter(Boolean))];
  if (pages.length > 1 && pages.every((p) => /^\d+$/.test(p))) return `pp. ${Math.min(...pages)}–${Math.max(...pages)}`;
  return pages[0] ? pageLabel(pages[0]) : '';
}

// A snapped card inside the story: its photo, the line the reader marked, and their own note.
const snap = (c) => h('button', { class: 'snap', type: 'button', lang: 'en', onclick: () => openCard(c.id), 'aria-label': 'Open card: ' + c.takeaway },
  c.thumb && h('img', { src: c.thumb, alt: '' }),
  h('span', { class: 'said' },
    c.passage ? h('q', null, c.passage) : c.turns[0] ? h('span', null, h('small', null, 'You asked '), c.turns[0].q) : h('span', null, c.takeaway),
    c.note && h('small', { class: 'note' }, c.note)));

function renderJourney(b) {
  const s = b.story, byId = new Map(b.cards.map((c) => [c.id, c]));
  const used = s.beats.flatMap((x) => x.cards).filter((id) => byId.has(id));
  // A card is shown at its first beat only, and a page label only where it changes.
  const shown = new Set();
  let lastWhere = '';
  const steps = s.beats.map((beat, i) => {
    const cards = beat.cards.map((id) => byId.get(id)).filter(Boolean);
    const fresh = cards.filter((c) => !shown.has(c.id) && shown.add(c.id));
    const where = pagesOf(cards);
    const label = where === lastWhere ? '' : where;
    lastWhere = where || lastWhere;
    return h('li', { class: 'beat', style: `--i:${i}` }, h('div', { class: 'where', lang: 'en' }, label),
      h('div', { class: 'body' }, h('p', null, beat.text), fresh.length > 0 && h('div', { class: 'snaps' }, fresh.map(snap))));
  });
  const here = h('li', { class: 'beat here', style: `--i:${steps.length}` }, h('div', { class: 'where', lang: 'en' }, b.bookmark ? markText(b.bookmark) : ''),
    h('div', { class: 'body' }, h('b', { lang: 'en' }, b.finished ? 'You finished the book' : 'You are here'), s.next && h('p', null, s.next)));
  const kept = new Set(used).size;
  $('journey').lang = b.storyLanguage || 'en';
  $('journey').replaceChildren(
    h('header', null, h('small', { class: 'kicker', lang: 'en' }, 'Your reading journey'), h('h3', null, h('span', null, s.title)),
      h('small', { class: 'muted', lang: 'en' }, `Connecting ${kept} of your ${b.cards.length} cards`)),
    h('ol', { class: 'path' }, steps, here));
  return [...steps, ...(s.next ? [here] : [])];
}

function renderStory() {
  const b = current(), ctl = [];
  player.stop();
  $('storyHead').replaceChildren(...bookHead(b, { story: 'How your reading connected', collage: 'Everything you kept', summary: 'The book as you read it' }[view]).filter(Boolean));
  const build = (label) => h('button', { class: 'btn' + (b.story ? '' : ' primary'), type: 'button', onclick: (e) =>
    { player.stop(); return busy(e.currentTarget, 'Writing…', $('storyMsg'), async () => {
      putBook((await apiJSON(`/books/${b.id}/story`, { method: 'POST' })).book);
      render();
    }); } }, label);
  $('asStory').setAttribute('aria-pressed', String(view === 'story'));
  $('asCollage').setAttribute('aria-pressed', String(view === 'collage'));
  $('asSummary').setAttribute('aria-pressed', String(view === 'summary'));
  $('summary').hidden = view !== 'summary';
  $('collage').hidden = view !== 'collage';
  renderCollage(b);
  $('journey').hidden = !b.story || view !== 'story';
  if (view === 'summary') {
    renderSummary(b, ctl);
    $('storyCtl').replaceChildren(...ctl);
    finishHiddenRecording();
    return;
  }
  finishHiddenRecording();
  if (b.story) {
    const parts = renderJourney(b);
    const follow = (i) => {
      if (view === 'story') {
        $('journey').classList.add('playing');
        parts[0].parentElement.classList.add('playing');
        parts.forEach((p, k) => p.classList.toggle('now', k === i));
        parts[i]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        const id = b.story.beats[i]?.cards[0];
        if (id) $('collage').querySelector(`[data-card="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    };
    const play = h('button', { class: 'btn primary', type: 'button', onclick: () => {
      if (player.owner === play) return player.stop();
      return player.start(play, parts.map((_, i) => `/books/${b.id}/story/${i}/audio`), $('storyMsg'), follow).finally(() => {
        if (player.owner === play) return;
        $('journey').classList.remove('playing');
        parts.forEach((p) => p.classList.remove('now'));
      });
    } }, 'Play the story');
    ctl.push(play);
    if (!b.example) ctl.push(build('Write it again'));
  } else {
    $('journey').replaceChildren();
    if (b.cards.length >= 2) ctl.push(build('Write my story'));
  }
  $('storyMsg').textContent = !b.story && b.cards.length < 2 ? 'Add at least two cards to this book, then write its story.' : '';
  $('storyCtl').replaceChildren(...ctl);
}

/* ---------- quiz ---------- */
function renderQuizHead(b) {
  const n = b.stats.right + b.stats.wrong;
  $('quizHead').replaceChildren(...bookHead(b, n ? `${b.stats.right} right of ${n} answered so far` : 'Recall beats rereading').filter(Boolean));
}

function renderQuiz() {
  const b = current();
  renderQuizHead(b);
  $('quiz').replaceChildren(...(b.quiz || []).map((q, qi) => {
    const why = h('p', { class: 'why', hidden: true });
    let answered = false;
    const opts = q.options.map((o, oi) => h('button', { class: 'opt', type: 'button', onclick: async () => {
      if (answered) return;
      answered = true;
      const ok = oi === q.answer;
      opts[oi].classList.add(ok ? 'right' : 'wrong');
      opts[q.answer].classList.add('right');
      why.textContent = (ok ? 'Correct. ' : 'Not this time. ') + q.why;
      why.hidden = false;
      try {
        b.stats = (await apiJSON(`/books/${b.id}/quiz/answer`, { method: 'POST', body: { question: q.q, option: o } })).stats;
        if (current() === b) renderQuizHead(b);
      } catch (e) { $('quizMsg').textContent = e.message; }
    } }, o));
    return h('div', { class: 'q' }, h('h3', null, `${qi + 1}. ${q.q}`), opts, why);
  }));
  const ctl = [];
  if (b.cards.length >= 2 && !(b.example && b.quiz)) {
    ctl.push(h('button', { class: 'btn' + (b.quiz ? '' : ' primary'), type: 'button', onclick: (e) => busy(e.currentTarget, 'Writing questions…', $('quizMsg'), async () => {
      putBook((await apiJSON(`/books/${b.id}/quiz`, { method: 'POST' })).book);
      render();
    }) }, b.quiz ? 'New questions' : 'Quiz me'));
  }
  $('quizMsg').textContent = !b.quiz && b.cards.length < 2 ? 'Add at least two cards to this book, then make a quiz.' : '';
  $('quizCtl').replaceChildren(...ctl);
}

/* ---------- about you ---------- */
function renderAbout(msgText = '') {
  const msg = h('p', { class: 'msg', role: 'status' }, msgText);
  const run = async (path, opts) => {
    try { memories = (await apiJSON(path, opts)).memories; renderAbout(); } catch (e) { msg.textContent = e.message; }
  };
  const input = h('input', { type: 'text', 'aria-label': 'Something about you', maxlength: 140, placeholder: 'For example: I manage a small team and love cricket' });
  const add = () => input.value.trim() && run('/memories', { method: 'POST', body: { fact: input.value } });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  $('aboutBody').replaceChildren(
    h('h2', null, 'What Afterpage knows about you'),
    h('p', { class: 'muted', style: 'margin:0' }, 'It uses this, and the books on your shelf, to explain things the way a friend would. It also adds what it picks up from your questions. Remove anything you like.'),
    h('div', null, memories.length ? memories.map((m) => h('div', { class: 'memory' }, h('span', null, m.fact), h('button', { class: 'link', type: 'button', 'aria-label': 'Forget: ' + m.fact, onclick: () => run('/memories/' + m.id, { method: 'DELETE' }) }, 'Forget'))) : h('p', { class: 'muted' }, 'Nothing yet.')),
    h('div', { class: 'detailask' }, input, h('button', { class: 'btn primary', type: 'button', onclick: add }, 'Add')),
    msg,
    renderKey(),
    h('button', { class: 'btn', type: 'button', onclick: () => $('about').close() }, 'Close'));
}

// A key opens this shelf on another browser, or after cookies are cleared.
function renderKey() {
  const shown = h('div');
  const msg = h('p', { class: 'msg', role: 'status' });
  const make = h('button', { class: 'btn', type: 'button' }, hasKey ? 'Make a new key' : 'Make a key');
  make.addEventListener('click', () => busy(make, 'Making…', msg, async () => {
    const { code } = await apiJSON('/key', { method: 'POST', body: {} });
    hasKey = true;
    const link = `${location.origin}/#key=${code}`;
    const copy = async (text, what) => {
      try { await navigator.clipboard.writeText(text); msg.textContent = `${what} copied.`; } catch { msg.textContent = `Copy the ${what.toLowerCase()} by hand.`; }
    };
    shown.replaceChildren(
      h('p', { class: 'key' }, code),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => copy(code, 'Key') }, 'Copy key'),
        h('button', { class: 'btn', type: 'button', onclick: () => copy(link, 'Link') }, 'Copy link'),
        navigator.share && h('button', { class: 'btn', type: 'button', onclick: () => navigator.share({ title: 'My Afterpage shelf', url: link }).catch(() => {}) }, 'Send to my phone')),
      h('p', { class: 'muted', style: 'margin:0' }, 'Save it somewhere safe. This is the only time it is shown. Making a new key stops this one working and signs out your other devices.'));
  }).then(() => { make.textContent = hasKey ? 'Make a new key' : 'Make a key'; }));
  const input = h('input', { type: 'text', 'aria-label': 'Your key', placeholder: 'XXXX-XXXX-XXXX-XXXX', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
  const open = h('button', { class: 'btn primary', type: 'button' }, 'Open');
  const go = () => input.value.trim() && busy(open, 'Opening…', msg, () => restoreShelf(input.value));
  open.addEventListener('click', go);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  return h('div', { class: 'cards' },
    h('h2', null, 'Your key'),
    h('p', { class: 'muted', style: 'margin:0' }, 'Your shelf is saved on Afterpage’s server. A key opens it on your phone or another computer, or here if you clear your cookies. Anyone with the key can open your shelf, so keep it private.'),
    make, shown,
    h('label', null, 'Have a key? Open that shelf here'),
    h('div', { class: 'detailask' }, input, open),
    msg);
}

// Tabs share the cookie, so a tab still showing the old shelf would save into the new one.
addEventListener('storage', (e) => { if (e.key === 'afterpage.reader') location.reload(); });

async function restoreShelf(code, fromLink = false) {
  const own = books.some((b) => !b.example) || memories.length > 0;
  if (own && !hasKey) {
    if (!confirm('This browser’s shelf has no key yet, so you will not be able to come back to it. Open the other shelf anyway?')) return;
  } else if (fromLink && !confirm('Open the shelf this key belongs to? This browser will switch to it. Only continue if the link came from you.')) return;
  await api('/restore', { method: 'POST', body: { code } });
  try { localStorage.setItem('afterpage.reader', String(Date.now())); } catch {}
  location.replace('/#shelf');
  location.reload();
}
$('aboutBtn').addEventListener('click', () => { renderAbout(); $('about').showModal(); });

/* ---------- start ---------- */
$('lang').addEventListener('change', async (e) => {
  try {
    await api('/settings', { method: 'PUT', body: { language: e.target.value } });
    e.target.dataset.saved = e.target.value;
  } catch (err) {
    e.target.value = e.target.dataset.saved;
    alert(err.message);
  }
});

// A key link (/#key=…) keeps the key in the fragment, so it never reaches the server's logs.
const linkKey = location.hash.startsWith('#key=') ? decodeURIComponent(location.hash.slice(5)) : '';
if (linkKey) history.replaceState(null, '', location.pathname + location.search);

try {
  const s = await apiJSON('/state');
  books = s.books;
  memories = s.memories;
  hasKey = s.hasKey;
  prompts = s.prompts;
  if (linkKey) {
    try { await restoreShelf(linkKey, true); } catch (e) { alert(e.message); }
  }
  currentId = localStorage.getItem('afterpage.book');
  if (!books.some((b) => b.id === currentId)) currentId = books[0].id;
  $('lang').replaceChildren(...s.languages.map((l) => h('option', { value: l.code, selected: l.code === s.language }, l.name)));
  $('lang').dataset.saved = s.language;
  select(currentId);
  // A key link pasted into an open tab only changes the fragment; reloading runs the start-up restore.
  addEventListener('hashchange', () => (location.hash.startsWith('#key=') ? location.reload() : route()));
  route();
} catch (e) {
  $('shelfMsg').textContent = e.message;
}
