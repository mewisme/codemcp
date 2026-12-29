/** Frame marks of the ask scene, shared by picture and sound. */
import { PROMPT } from "../../story.ts";
import { rand } from "../../design/motion.ts";

const BREAK = PROMPT.indexOf("Find");
export const LINE_1 = PROMPT.slice(0, BREAK).trimEnd();
export const LINE_2 = PROMPT.slice(BREAK);

export const TYPE_1 = 24;
export const TYPE_2 = 118;
export const SEND = 169;
export const CONDENSE = 232;
export const LEAVE = 262;

/** Frame at which each character of a run appears, with a human, uneven rhythm. */
function schedule(text: string, start: number, seed: number): number[] {
  let at = start;
  return Array.from(text, (ch, i) => {
    at += 1.4 + rand(seed + i) * 2.2 + (ch === " " ? 1.2 : 0);
    return Math.round(at);
  });
}

export const KEYS_1 = schedule(LINE_1, TYPE_1, 1);
export const KEYS_2 = schedule(LINE_2, TYPE_2, 90);
