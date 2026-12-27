import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

if (existsSync('.env')) process.loadEnvFile('.env');

const BASE = process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai';

export type ChatModel = 'sarvam-105b' | 'gemma4';

// INR, from docs.sarvam.ai pricing on 2026-12-25, excluding GST.
// The sarvam-105b price is introductory and listed as ending with 2026.
export const PRICE = {
  chat: { 'sarvam-105b': { in: 10, out: 25 }, gemma4: { in: 35, out: 90 } } as Record<ChatModel, { in: number; out: number }>, // per 1M tokens
  parsePage: 0.5,
  ttsPer1kChars: 2,
  sttPerMinute: 0.49,
};

// Errors that will fail every later call too: bad key or no credit.
export class FatalError extends Error {}

export function requireKey() {
  if (process.env.SARVAM_API_KEY) return;
  console.error('SARVAM_API_KEY is not set. Copy .env.example to .env and put the key there.');
  process.exit(1);
}

async function call(path: string, init: RequestInit = {}, tries = 0): Promise<any> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'api-subscription-key': process.env.SARVAM_API_KEY ?? '', ...(init.headers as Record<string, string>) },
    signal: AbortSignal.timeout(120_000),
  });
  if (res.status === 429 && tries < 3) {
    await sleep(Math.max(Number(res.headers.get('retry-after')) || 0, 3 * 2 ** tries) * 1000);
    return call(path, init, tries + 1);
  }
  if (!res.ok) {
    const msg = `${path} returned ${res.status}: ${(await res.text()).slice(0, 400)}`;
    throw [401, 402, 403].includes(res.status) ? new FatalError(msg) : new Error(msg);
  }
  return res.json();
}

const postJSON = (path: string, body: unknown) =>
  call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function chatJSON(o: { model: ChatModel; content: unknown; schema: object; name: string; maxTokens?: number; temperature?: number }) {
  const r = await postJSON('/v2/chat/completions', {
    model: o.model,
    messages: [{ role: 'user', content: o.content }],
    max_tokens: o.maxTokens ?? 4000,
    temperature: o.temperature ?? 0.3,
    // With its default reasoning on, sarvam-105b often fills Hindi and Telugu JSON with "..." or runs to the token limit.
    ...(o.model === 'sarvam-105b' ? { reasoning_effort: 'none' } : {}),
    response_format: { type: 'json_schema', json_schema: { name: o.name, strict: true, schema: o.schema } },
  });
  const choice = r.choices?.[0];
  const text = choice?.message?.content;
  if (!text) throw new Error(`${o.model} returned no content (finish_reason ${choice?.finish_reason})`);
  const usage = r.usage || {};
  const p = PRICE.chat[o.model];
  const cost = ((usage.prompt_tokens || 0) * p.in + (usage.completion_tokens || 0) * p.out) / 1e6;
  try {
    return { data: JSON.parse(text), usage, cost };
  } catch {
    throw new Error(`${o.model} returned invalid JSON (finish_reason ${choice.finish_reason}): ${text.slice(0, 200)}`);
  }
}

export async function parsePage(jpeg: Buffer, { language = 'en-IN', timeoutMs = 180_000 } = {}) {
  const form = new FormData();
  form.append('file', new Blob([jpeg as BlobPart], { type: 'image/jpeg' }), 'page.jpg');
  form.append('language', language);
  form.append('output_format', 'md');
  form.append('model', 'sarvam-vision-v1');
  const { job_id } = await call('/doc-ai/v1/job/parse', { method: 'POST', body: form });

  const deadline = Date.now() + timeoutMs;
  let st: any;
  do {
    if (Date.now() > deadline) throw new Error(`parse job ${job_id} not finished after ${timeoutMs / 1000}s`);
    await sleep(1000);
    st = await call(`/doc-ai/v1/job/${job_id}/status`);
  } while (!['completed', 'partially_completed', 'failed', 'rejected'].includes(st.status));
  if (!['completed', 'partially_completed'].includes(st.status)) {
    throw new Error(`parse job ${st.status}: ${st.error?.message || 'no error message'}`);
  }

  const res = await call(`/doc-ai/v1/job/${job_id}/results`);
  const text: string = (res.documents || [])
    .flatMap((d: any) => d.pages || [])
    .flatMap((p: any) => [...(p.blocks || [])].sort((a, b) => a.reading_order - b.reading_order))
    .map((b: any) => b.text)
    .join('\n\n');
  return { text, cost: PRICE.parsePage * (st.usage?.pages_processed || 1) };
}

export async function speak(text: string, o: { language: string; speaker: string; codec?: 'wav' | 'mp3' }) {
  const r = await postJSON('/text-to-speech', {
    text,
    language_code: o.language,
    speaker: o.speaker,
    model: 'bulbul:v4-flash',
    output_audio_codec: o.codec ?? 'wav',
  });
  return { audio: Buffer.from(r.audios[0], 'base64'), cost: (text.length / 1000) * PRICE.ttsPer1kChars };
}

export async function transcribe(audio: Uint8Array, { mime = 'audio/wav', filename = 'note.wav', language = 'unknown' } = {}) {
  const form = new FormData();
  form.append('file', new Blob([audio as BlobPart], { type: mime }), filename);
  form.append('model', 'saaras:v4');
  form.append('mode', 'transcribe');
  form.append('language_code', language);
  const r = await call('/speech-to-text', { method: 'POST', body: form });
  return { text: r.transcript as string, language: r.language_code as string | null };
}
