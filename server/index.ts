import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { openStore } from './db.ts';
import { requireKey } from './sarvam.ts';

requireKey();
const reader = process.env.PAGE_READER || 'sarvam';
if (reader !== 'sarvam' && reader !== 'gemma4') {
  console.error('PAGE_READER must be "sarvam" or "gemma4".');
  process.exit(1);
}
const port = Number(process.env.PORT) || 3000;
const hostname = process.env.HOST || '127.0.0.1';
serve({ fetch: createApp(openStore(process.env.DB_FILE || 'data/afterpage.db'), reader).fetch, port, hostname }, () =>
  console.log(`Afterpage on http://${hostname}:${port}, reading pages with ${reader}`));
