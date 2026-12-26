// Speaks a sentence per language, then transcribes that audio back. Costs under INR 1.
import { mkdirSync, writeFileSync } from 'node:fs';
import { FatalError, requireKey, speak, transcribe } from '../server/sarvam.ts';

const CASES = [
  { language: 'en-IN', speaker: 'simran_en_narration', text: 'An obstacle is material to work with, not a reason to stop.' },
  { language: 'hi-IN', speaker: 'simran_hi_narration', text: 'रुकावट रुकने का कारण नहीं है, वह काम का हिस्सा है।' },
  { language: 'te-IN', speaker: 'kavitha_te_narration', text: 'అడ్డంకి ఆగిపోవడానికి కారణం కాదు, అది పనిలో భాగం.' },
];

requireKey();
mkdirSync('spike/out', { recursive: true });
let failures = 0;
for (const { text, language, speaker } of CASES) {
  let step = 'text to speech';
  try {
    let t0 = performance.now();
    const { audio } = await speak(text, { language, speaker });
    const file = `spike/out/smoke-${language}.wav`;
    writeFileSync(file, audio);
    console.log(`${language} text to speech OK, ${((performance.now() - t0) / 1000).toFixed(1)}s, ${file}`);
    step = 'speech to text';
    t0 = performance.now();
    const heard = await transcribe(audio);
    if (!heard.text) throw new Error('empty transcript');
    console.log(`${language} speech to text OK, ${((performance.now() - t0) / 1000).toFixed(1)}s, detected ${heard.language}\n  said:  ${text}\n  heard: ${heard.text}`);
  } catch (e) {
    failures++;
    console.error(`${language} ${step} FAILED: ${e.message}`);
    if (e instanceof FatalError) break;
  }
}
process.exit(failures ? 1 : 0);
