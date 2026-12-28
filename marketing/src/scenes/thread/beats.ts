import type { MarkTiming } from "./Lockup.tsx";

/** The reveal's timing, shared by picture and sound. */
export const SHOOT = 10;
export const HEADLINE = 62;
export const CLIENTS = [104, 122, 140] as const;
export const RETRACT = 244;
export const MARK: MarkTiming = { lead: 266, draw: 284, done: 340, move: 350, word: 382 };
export const PUSH = 420;
