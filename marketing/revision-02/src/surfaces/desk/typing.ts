/**
 * The question of shot `outside`, key by key. `audio-cues/typing.json` is this table for the sound; after a change:
 *   node -e "import('./src/surfaces/desk/typing.ts').then((m)=>require('fs').writeFileSync('audio-cues/typing.json',m.cueSheet()))"
 */
import { FPS, T } from "../../lib/timeline.ts";

export const QUESTION = "A customer was charged twice for one order. Find out why.";

export interface Key {
  /** Film frame on which the character is on screen. */
  f: number;
  char: string;
}

/** Relative wait before a key: quick inside a word, a breath between words, a thought between sentences. */
function wait(i: number): number {
  if (i === 0) return 0;
  const before = QUESTION[i - 1];
  const uneven = 0.78 + 0.5 * ((((i * 7 + 3) * 13) % 17) / 16);
  if (before === " ") return (QUESTION[i - 2] === "." ? 5.2 : 2) * uneven;
  return (QUESTION[i] === " " ? 1.15 : 0.9) * uneven;
}

function keys(): Key[] {
  const at: number[] = [];
  let sum = 0;
  for (let i = 0; i < QUESTION.length; i++) at.push((sum += wait(i)));
  return at.map((t, i) => ({ f: T.typeStart + Math.round((t / sum) * (T.typeEnd - T.typeStart)), char: QUESTION[i] as string }));
}

export const KEYS: readonly Key[] = keys();

/** How many characters are typed at film frame `f`. */
export const typedAt = (f: number): number => KEYS.reduce((n, k) => (f >= k.f ? n + 1 : n), 0);

export const cueSheet = (): string => `${JSON.stringify({ fps: FPS, text: QUESTION, send: T.send, keys: KEYS }, null, 2)}\n`;
