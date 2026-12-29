/** Vertical layout of the conversation. Every block knows its height, so scrolling is a pure function of the film frame. */
import { FRAMES, T } from "../../lib/timeline.ts";

export const W = 760;
export const HEADER = 88;
export const INSET = 40;
/** The conversation starts mid-slab: shot `outside` frames the middle of it. */
const TOP = 336;
/** Bottom edge of the visible conversation, above the composer. */
export const FLOOR = 944;
const PAD = 34;
export const LINE = 42;

export interface Block {
  id: string;
  at: number;
  gap: number;
  height: (f: number) => number;
}

export interface Placed {
  id: string;
  top: number;
  bottom: number;
}

function place(blocks: readonly Block[], f: number): { placed: Placed[]; end: number } {
  let y = TOP;
  const placed: Placed[] = [];
  for (const b of blocks) {
    if (f < b.at) continue;
    if (placed.length > 0) y += b.gap;
    const top = y;
    y += b.height(f);
    placed.push({ id: b.id, top, bottom: y });
  }
  return { placed, end: y };
}

/** Frames over which the view follows new content. */
const FOLLOW = 18;

/** Height of the fade under the header. */
export const FADE = 18;

/** Moves on until the block that the header would cut is gone as a whole. */
function clear({ placed }: { placed: Placed[] }, scroll: number): number {
  const cut = placed.find((p) => p.top - scroll < HEADER + FADE && p.bottom - scroll > HEADER);
  return cut ? cut.bottom - HEADER : scroll;
}

/** The furthest each frame has had to scroll so far. The view never turns back when a finished call folds its details. */
function furthest(blocks: readonly Block[]): number[] {
  let max = 0;
  return Array.from({ length: FRAMES }, (_, f) => {
    const content = place(blocks, ROOM.find(([a, b]) => f >= a && f < b)?.[1] ?? f);
    return (max = clear(content, Math.max(max, content.end + PAD - FLOOR)));
  });
}

/** Positions on the slab. The view trails the content by a smooth window, so it never jumps. */
export function layoutOf(blocks: readonly Block[]): (f: number) => Placed[] {
  const goals = furthest(blocks);
  return (f) => {
    let scroll = 0;
    let weight = 0;
    for (let k = 0; k < FOLLOW; k++) {
      const w = Math.sin((Math.PI * (k + 0.5)) / FOLLOW);
      scroll += w * (goals[Math.max(0, f - k)] ?? 0);
      weight += w;
    }
    return place(blocks, f).placed.map((p) => ({ ...p, top: p.top - scroll / weight }));
  };
}

/** Words of a streamed text with the frame each one arrives. */
export interface Stream {
  lines: readonly string[];
  from: number;
  to: number;
}

function wordFrames({ lines, from, to }: Stream): { line: number; end: number; f: number }[] {
  const words = lines.flatMap((text, line) => [...text.matchAll(/\S+\s*/g)].map((m) => ({ line, end: m.index + m[0].length, stop: /[.?]\s*$/.test(m[0]) })));
  let sum = 0;
  const at = words.map((w, i) => {
    const t = sum;
    sum += (w.stop ? 2 : 1) * (0.7 + 0.6 * (((i * 5) % 7) / 6));
    return t;
  });
  const last = at[at.length - 1] || 1;
  return words.map((w, i) => ({ line: w.line, end: w.end, f: from + Math.round(((at[i] as number) / last) * (to - from)) }));
}

/** How much of every line has arrived. */
export function streamed(s: Stream, f: number): string[] {
  const out: string[] = [];
  for (const w of wordFrames(s)) if (f >= w.f) out[w.line] = (s.lines[w.line] as string).slice(0, w.end);
  return out;
}

export const streamHeight = (s: Stream) => (f: number): number => Math.max(1, streamed(s, f).length) * LINE;

export const REPLY: Stream = { lines: ["I can't see your code. Can you paste", "the files that handle payment?"], from: T.replyStart, to: T.replyEnd };
export const CONNECTED = 1090;
export const START: Stream = { lines: ["Now I can read the project."], from: CONNECTED + 8, to: CONNECTED + 20 };
export const FOUND: Stream = { lines: ["Found it. The key is created inside the retry", "loop, so every retry looks like a new order."], from: T.foundReply, to: T.foundReplyEnd };
export const OFFER: Stream = { lines: ["I can move it out of the loop. One line."], from: 2020, to: 2042 };
export const DONE: Stream = { lines: ["Fixed, tested and committed.", "Nothing was pushed."], from: T.commitDone + 2, to: T.commitDone + 11 };

/** Spans whose whole content gets its room at the start, so that nothing moves while it is read. */
const ROOM = [[T.foundReply - 8, T.callEdit], [T.commitAllowed, DONE.to]] as const;
