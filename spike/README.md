# Page photo to card spike

Runs two routes on every page photo and compares the cards, time and estimated cost.

- **A:** Document AI Parse reads the page, then `sarvam-105b` writes the card.
- **B:** `gemma4` reads the photo and writes the card.

## Setup

Node 24 (`nvm use`). Run `npm install`, copy `.env.example` to `.env`, and put your
Sarvam key in it.

## Run

```bash
npm run smoke
```

Checks text to speech and speech to text in English, Hindi and Telugu.

```bash
npm run spike
```

Reads photos (JPEG, PNG, WebP; HEIC on macOS only) from `spike/pages/`, which git ignores. To
give a photo a reader's note, add a text file with the same name: `p1.jpg` and `p1.txt`.

Options: another folder, the page language, and the book title.

```bash
npm run spike -- spike/sample --lang en-IN --title "Sample"
```

Results go to `spike/out/<time>/`: `report.html` shows each photo beside its two cards,
`results.json` has everything, including the OCR text and token counts.

## Reading the report

The target is a right card about 8 times in 10, judged by eye. Two hints help: the word
count (35 at most), and how much of the passage appears in the OCR text. A low share means
the model paraphrased or invented the passage, or that OCR misread the page.

Costs use the list prices in `server/sarvam.ts`, before GST.
