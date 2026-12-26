# Afterpage

Read a book in one language and remember it in yours (English, Hindi or Telugu).

- **Ask a page.** Snap it, or paste a screenshot, and ask aloud. A friendly voice explains it
  with examples that fit you, and you can ask more.
- **Mark lines, snap once.** Lines you highlighted or underlined on the page each become a card,
  in the author's exact words.
- **It knows you.** "About you" lists what the app has learned from your own words. You can add
  to it or remove anything.
- **It becomes a deck.** Every question or note is a card. A book's cards turn into a narrated
  story, a collage and a quiz.
- **Say a bookmark.** "I'm on page 40 of Dare to Lead", in any language.

## Run

Needs Node 24 (`nvm use`).

```bash
npm install
cp .env.example .env   # then put your Sarvam key in .env
npm start
```

Open http://localhost:3000. `npm run dev` restarts on server changes.

| Setting in `.env` | Default | Meaning |
|---|---|---|
| `SARVAM_API_KEY` | none | Required. Stays on the server. |
| `PAGE_READER` | `sarvam` | `sarvam`: Document AI, then `sarvam-105b`. `gemma4`: the model reads the photo directly. |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | `HOST=0.0.0.0` lets other devices on the network in. |
| `DB_FILE` | `data/afterpage.db` | SQLite file with cards, photos and cached narration. |

**On a phone:** browsers allow the microphone only over HTTPS (or on localhost), so use an
HTTPS tunnel to test voice notes. The camera works without it. Anyone with the address can
spend your Sarvam credit, so keep it private and close it afterwards.

## Check

```bash
npm test            # API tests against a stand-in for Sarvam; no key needed
npm run typecheck
npm run smoke       # real speech calls
npm run spike       # compares both page readers, see spike/README.md
```

## Layout

- `server/app.ts`: HTTP routes. `ai.ts` and `card.ts`: prompts and reply checks. `sarvam.ts`:
  Sarvam calls. `db.ts`: storage. `language.ts`: reader languages and voices.
  `titles.ts`: matches spoken book names to the shelf.
- `web/`: the app, plain HTML, CSS and JavaScript.
- `events` table: card opens, questions, story plays, collage opens and quiz right/wrong, the
  retention evidence.

Each browser gets its own private reader through a cookie; there is no sign-in, so clearing
cookies loses access to the cards.
