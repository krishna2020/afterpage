// Matches a spoken book title to the shelf. Done in code because a model shown the shelf
// tends to pick a book from it even when the reader named a different one.

const simplify = (t: string) =>
  t.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().replace(/^(the|a|an) /, '');

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

export function matchTitle(spoken: string, shelf: string[]): string | null {
  const s = simplify(spoken);
  if (!s) return null;
  let best: { title: string; score: number } | null = null;
  for (const title of shelf) {
    const t = simplify(title);
    // People often drop a subtitle: "Sapiens" for "Sapiens: A Brief History of Humankind".
    const main = simplify(title.split(/[:(–—]/)[0]);
    const score = Math.max(...[t, main].filter(Boolean).map((x) => 1 - distance(s, x) / Math.max(s.length, x.length)));
    if (!best || score > best.score) best = { title, score };
  }
  return best && best.score >= 0.75 ? best.title : null;
}

// A shelf title said word for word inside a longer sentence.
export function titleIn(text: string, shelf: string[]): string | null {
  const said = ` ${simplify(text)} `;
  return shelf.find((title) => simplify(title).length >= 5 && said.includes(` ${simplify(title)} `)) ?? null;
}
