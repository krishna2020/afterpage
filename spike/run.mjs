// Compares two ways of turning a page photo into a card. See spike/README.md.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { CARD_SCHEMA, cardPrompt, overlap, toCard, wordCount } from '../server/card.ts';
import { normalisePhoto } from '../server/photo.ts';
import { chatJSON, FatalError, parsePage, requireKey } from '../server/sarvam.ts';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { lang: { type: 'string', default: 'en-IN' }, title: { type: 'string', default: '' } },
});
const dir = positionals[0] || 'spike/pages';
const photos = existsSync(dir)
  ? readdirSync(dir).filter((f) => /\.(jpe?g|png|webp|heic)$/i.test(f)).sort()
  : [];
if (!photos.length) {
  console.error(`No page photos (jpg, png, webp, heic) in ${dir}.`);
  process.exit(1);
}
requireKey();

async function prepare(file) {
  let input = readFileSync(file);
  if (/\.heic$/i.test(file)) {
    // sharp's prebuilt binaries cannot decode iPhone HEIC; macOS sips can.
    const tmp = mkdtempSync(path.join(tmpdir(), 'spike-'));
    try {
      const out = path.join(tmp, 'page.jpg');
      execFileSync('sips', ['-s', 'format', 'jpeg', path.resolve(file), '--out', out], { stdio: 'ignore' });
      input = readFileSync(out);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return normalisePhoto(input);
}

async function routeA(jpeg, ctx) {
  const t0 = performance.now();
  const page = await parsePage(jpeg, { language: opt.lang });
  const parseMs = performance.now() - t0;
  const r = await chatJSON({
    model: 'sarvam-105b', name: 'card', schema: CARD_SCHEMA,
    content: cardPrompt({ ...ctx, ocrText: page.text }),
  });
  return { card: toCard(r.data, ctx.note), cost: page.cost + r.cost, parseMs, usage: r.usage, ocrText: page.text };
}

async function routeB(jpeg, ctx) {
  const r = await chatJSON({
    model: 'gemma4', name: 'card', schema: CARD_SCHEMA,
    content: [
      { type: 'text', text: cardPrompt(ctx) },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
    ],
  });
  return { card: toCard(r.data, ctx.note), cost: r.cost, usage: r.usage };
}

async function timed(route, ...args) {
  const t0 = performance.now();
  try {
    return { ...(await route(...args)), ms: performance.now() - t0 };
  } catch (e) {
    if (e instanceof FatalError) throw e;
    return { failed: e.message, ms: performance.now() - t0 };
  }
}

const outDir = path.join('spike/out', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(outDir, { recursive: true });
const rows = [];

for (const photo of photos) {
  const noteFile = path.join(dir, photo.replace(/\.[^.]+$/, '.txt'));
  const ctx = { note: existsSync(noteFile) ? readFileSync(noteFile, 'utf8').trim() : '', title: opt.title };
  let jpeg;
  try {
    jpeg = await prepare(path.join(dir, photo));
  } catch (e) {
    console.log(`${photo}: could not read the image (${e.message})`);
    rows.push({ photo, unreadable: e.message });
    continue;
  }
  const [a, b] = await Promise.all([timed(routeA, jpeg, ctx), timed(routeB, jpeg, ctx)]).catch((e) => {
    console.error(`Stopping: ${e.message}`);
    process.exit(1);
  });
  for (const r of [a, b]) {
    if (!r.card?.passage) continue;
    r.passageWords = wordCount(r.card.passage);
    if (a.ocrText) r.overlap = overlap(r.card.passage, a.ocrText);
  }
  const thumb = (await sharp(jpeg).resize(500).jpeg({ quality: 70 }).toBuffer()).toString('base64');
  rows.push({ photo, note: ctx.note, a, b, thumb });
  console.log(`${photo}\n  A ${line(a)}\n  B ${line(b)}`);
  save();
}
summary();

function line(r) {
  const t = `${(r.ms / 1000).toFixed(1)}s`;
  if (r.failed) return `${t} FAILED ${r.failed}`;
  return `${t} ₹${r.cost.toFixed(3)} ${r.card.error ? 'rejected page: ' + r.card.error : r.card.takeaway}`;
}

function save() {
  writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(rows.map(({ thumb, ...r }) => r), null, 2));
  writeFileSync(path.join(outDir, 'report.html'), report());
}

function summary() {
  save();
  for (const k of ['a', 'b']) {
    const all = rows.filter((r) => r[k]).map((r) => r[k]);
    const ok = all.filter((r) => r.card && !r.card.error);
    const ms = ok.map((r) => r.ms).sort((x, y) => x - y);
    console.log(`Route ${k.toUpperCase()}: ${ok.length}/${rows.length} cards` + (ok.length
      ? `, median ${(ms[Math.floor(ms.length / 2)] / 1000).toFixed(1)}s, slowest ${(ms.at(-1) / 1000).toFixed(1)}s, ₹${(ok.reduce((s, r) => s + r.cost, 0) / ok.length).toFixed(3)} per card`
      : ''));
  }
  console.log(`Open ${path.join(outDir, 'report.html')} to judge the cards.`);
}

function report() {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const cell = (r) => {
    if (r.failed) return `<td><b>Failed</b> after ${(r.ms / 1000).toFixed(1)}s<br>${esc(r.failed)}</td>`;
    const c = r.card;
    const meta = `${(r.ms / 1000).toFixed(1)}s · ₹${r.cost.toFixed(3)}`;
    if (c.error) return `<td><b>Page rejected:</b> ${esc(c.error)}<p class="m">${meta}</p></td>`;
    const match = r.overlap == null ? '' : ` · ${Math.round(r.overlap * 100)}% of passage found in OCR text`;
    return `<td><blockquote>${esc(c.passage)}</blockquote><b>${esc(c.takeaway)}</b>
      <p>${esc(c.book_title || 'no title')} · ${esc(c.author || 'no author')} · p. ${esc(c.page || '?')} · ${esc(c.tags.join(', '))}</p>
      <p class="m">${meta} · ${r.passageWords ?? 0} words${r.passageWords > 35 ? ' (over 35)' : ''}${match}</p></td>`;
  };
  const body = rows.map((r) => r.unreadable
    ? `<tr><td>${esc(r.photo)}</td><td colspan="2">Could not read the image: ${esc(r.unreadable)}</td></tr>`
    : `<tr><td><img src="data:image/jpeg;base64,${r.thumb}" alt=""><br>${esc(r.photo)}<br><i>${esc(r.note || 'no note')}</i></td>${cell(r.a)}${cell(r.b)}</tr>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>Card spike</title><style>
    body{font:15px/1.5 system-ui;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:12px;vertical-align:top;text-align:left;max-width:420px}
    img{width:300px}blockquote{margin:0 0 8px;padding-left:10px;border-left:3px solid #e0b400}.m{color:#666;font-size:13px}</style>
    <table><tr><th>Page</th><th>A: Document AI + sarvam-105b</th><th>B: gemma4</th></tr>${body}</table>`;
}
