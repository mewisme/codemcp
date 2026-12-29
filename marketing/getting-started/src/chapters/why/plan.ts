import { at, typing, type Plan } from "../../lib/timeline.ts";

/** One round of the errand: copy the code, paste it, run the tests, copy the error, send it back. */
export interface Lap { copy: number; paste: number; run: number; error: number; grab: number; back: number; send: number; reply: number }

const l = (s: number) => at("why.loop", s);
const c = (s: number) => at("why.connect", s);
const z = (s: number) => at("why.tease", s);

export const T = {
  rise: at("why.ask", 0), send: at("why.ask", 0.95), tries: [at("why.ask", 1.5), at("why.ask", 3)],
  stage: at("why.ask", -0.35), answer: l(0.25), keys: l(0.7),
  laps: [
    { copy: l(1.6), paste: l(2.55), run: l(2.85), error: l(3.45), grab: l(4.1), back: l(4.95), send: l(5.1), reply: l(5.25) },
    { copy: l(5.85), paste: l(6.5), run: l(6.7), error: l(7.1), grab: l(7.45), back: l(8), send: l(8.1), reply: l(8.2) },
    { copy: l(8.55), paste: l(8.95), run: l(9.05), error: l(9.3), grab: 1e9, back: 1e9, send: 1e9, reply: 1e9 },
  ] satisfies Lap[],
  drop: c(0), windows: c(0.35), ask: c(1.2), reach: c(1.8), joined: c(2.7), edit: c(3), test: c(3.35), clear: at("why.connect", -0.35),
  board: at("why.connect", -0.2), mine: z(1.55), refresh: z(3.05), fresh: z(3.65), sink: at("why.tease", -0.3),
  lets: at("why.lets", 0.1),
};

const done = 1e8;
export const plan: Plan = {
  sounds: [
    { at: T.rise + 4, kind: "move" }, { at: T.send, kind: "send" }, { at: T.tries[0]! + 30, kind: "error" }, { at: T.stage + 6, kind: "move" }, { at: T.keys + 8, kind: "tick" },
    ...T.laps.flatMap((q, i): Plan["sounds"] => [
      { at: q.copy, kind: "key" }, { at: q.paste, kind: "key" }, ...(i === 0 ? typing(q.run, q.run + 24) : []), { at: q.error, kind: "error" },
      ...(q.grab < done ? [{ at: q.grab, kind: "key" as const }, { at: q.back, kind: "key" as const }, { at: q.send, kind: "send" as const }] : []),
    ]),
    { at: T.drop + 4, kind: "move" }, { at: T.ask, kind: "send" }, { at: T.joined, kind: "connect" }, { at: T.edit, kind: "edit" }, { at: T.test + 24, kind: "success" },
    { at: T.board, kind: "move" }, { at: T.mine, kind: "toggle" }, { at: T.refresh, kind: "refresh" }, { at: T.fresh, kind: "success" }, { at: T.lets, kind: "tick" },
  ],
};
