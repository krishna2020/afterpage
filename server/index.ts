import path from 'node:path';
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
// On Railway the database goes on the service's volume; the rest of a container is wiped on every deploy.
const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const onRailway = process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_ENVIRONMENT;
if (onRailway && !volume && !process.env.DB_FILE) {
  console.error('Attach a volume to this Railway service, or set DB_FILE, so readers\' shelves survive a redeploy.');
  process.exit(1);
}
const dbFile = process.env.DB_FILE || (volume ? path.join(volume, 'afterpage.db') : 'data/afterpage.db');
const port = Number(process.env.PORT) || 3000;
const hostname = process.env.HOST || '127.0.0.1';
serve({ fetch: createApp(openStore(dbFile), reader).fetch, port, hostname }, () =>
  console.log(`Afterpage on http://${hostname}:${port}, reading pages with ${reader}, data in ${dbFile}`));
