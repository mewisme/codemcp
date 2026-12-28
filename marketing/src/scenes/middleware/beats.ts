/** The hook's rhythm, shared by picture and sound. */

/** Frame the loop stops dead. */
export const FREEZE = 300;

export interface Hit {
  f: number;
  key: "C" | "V";
  word: string;
}

/** Copy/paste slams, periods 75 → 40 → 20 → 10. */
export const HITS: readonly Hit[] = [
  { f: 12, key: "C", word: "Copy." },
  { f: 87, key: "V", word: "Paste." },
  { f: 162, key: "C", word: "Explain." },
  { f: 202, key: "V", word: "Repeat." },
  { f: 242, key: "C", word: "Copy." },
  { f: 262, key: "V", word: "Paste." },
  { f: 278, key: "C", word: "Copy." },
  { f: 290, key: "V", word: "Paste." },
];

/** Spawn frames of the snippet storm: gaps shrink until the freeze. */
export const STORM: readonly number[] = (() => {
  const frames: number[] = [];
  for (let f = 150, gap = 16; f < FREEZE - 4; f += gap, gap = Math.max(2.4, gap * 0.9)) frames.push(Math.round(f));
  return frames;
})();
