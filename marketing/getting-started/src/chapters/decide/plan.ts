import { at, beat, typing, type Plan } from "../../lib/timeline.ts";

/** Two requests in front of the three checks. */
export const G = {
  in: at("dec.gates", 1.1), say: at("dec.gates", 1.3), ask: at("dec.gates", 2), granted: at("dec.gates", 2.5), toMode: at("dec.gates", 3), asks: at("dec.gates", 3.5), toYou: at("dec.gates", 4),
  click: at("dec.gates", 5.1), go: at("dec.gates", 5.25), done: at("dec.gates", 5.8), swap: at("dec.gates", 6.2), ask2: at("dec.gates", 6.3), refused: at("dec.gates", 6.85), back: at("dec.gates", 7.6), out: at("dec.gates", -0.25),
};
/** The modes from the strictest to the freest, then the one to stay on. */
export const M = { in: at("dec.modes", 0), rows: [0.4, 1.1, 1.8, 2.5, 3.2].map((s) => at("dec.modes", s)), stay: at("dec.modes", 4.3), where: at("dec.modes", 5.2), out: at("dec.modes", -0.3) };
/** A second window for the practice, activated there. */
export const P = { in: at("dec.modes", -0.2), second: at("dec.practice", 0.4), cursor: at("dec.practice", 1.7), click: at("dec.practice", 2.1), client: at("dec.practice", 2.7), out: at("dec.practice", -0.35) };

/** The five lessons happen in one window, which stands still from `R.in` to `K.out`. */
export const R = { in: P.out, ask: at("dec.read", 0.5), scan: at("dec.read", 1), done: at("dec.read", 2.2), answer: at("dec.read", 2.4), calm: at("dec.read", 3), out: at("dec.read", -0.2) };
export const W = {
  page: at("dec.deny", 0.3), line: at("dec.deny", 1.2), mark: at("dec.deny", 2.1), who: at("dec.deny", 3), theo: at("dec.deny", 3.7), whoOut: at("dec.deny", 5.7), answer: at("dec.deny", 5.8),
  cursor: at("dec.deny", 6.4), deny: at("dec.deny", 6.8), file: at("dec.deny", 7.3), same: at("dec.deny", 7.8), out: at("dec.deny", -0.2),
};
export const V = {
  in: at("dec.revise", 0), type: at("dec.revise", 0.6), typed: at("dec.revise", 1.9), send: at("dec.revise", 2.2), page: at("dec.revise", 2.5), away: at("dec.revise", 2.7), line: at("dec.revise", 3.1), mark: at("dec.revise", 3.8),
  cursor: at("dec.revise", 6), once: at("dec.revise", 6.4), file: at("dec.revise", 6.9), saved: at("dec.revise", 7.2), out: at("dec.revise", -0.2),
};
export const X = {
  page: at("dec.execute", 0.3), command: at("dec.execute", 0.7), where: at("dec.execute", 3), cursor: at("dec.execute", 4.4), once: at("dec.execute", 4.8), run: at("dec.execute", 5.3), passed: at("dec.execute", 6.3), out: at("dec.execute", -0.2),
};
export const N = { page: at("dec.network", 0.2), what: at("dec.network", 0.6), none: at("dec.network", 1.4), cursor: at("dec.network", 2.6), once: at("dec.network", 3), fetch: at("dec.network", 3.2), stored: at("dec.network", 4.1), out: at("dec.network", -0.25) };
export const K = {
  page: at("dec.control", 0.2), what: at("dec.control", 0.6), cursor: at("dec.control", 1.9), once: at("dec.control", 2.3), dot: at("dec.control", 2.7), consent: at("dec.control", 4.4), tickCursor: at("dec.control", 5.7), tick: at("dec.control", 6.1), all: at("dec.control", 6.5), out: at("dec.control", -0.3),
};
/** Three answers, and the permission no answer adds. */
export const O = { deny: at("dec.once", 0), once: at("dec.once", 0.7), session: at("dec.once", 1.6), missing: at("dec.once", 4), closed: at("dec.once", 4.7), out: at("dec.once", -0.3) };

export const plan: Plan = {
  sounds: [
    { at: beat("dec.gates").from + 6, kind: "turn" }, { at: G.ask, kind: "send" }, { at: G.granted, kind: "tick" }, { at: G.toYou + 34, kind: "request" }, { at: G.click, kind: "allow" }, { at: G.done, kind: "success" }, { at: G.refused, kind: "error" },
    ...M.rows.map((f) => ({ at: f, kind: "tick" as const })), { at: M.stay, kind: "toggle" },
    { at: P.second, kind: "move" }, { at: P.click, kind: "click" }, { at: P.client + 30, kind: "connect" },
    { at: R.in, kind: "move" }, { at: R.ask, kind: "send" }, { at: R.done, kind: "success" },
    { at: W.page, kind: "request" }, { at: W.who, kind: "tick" }, { at: W.deny, kind: "click" }, { at: W.deny + 8, kind: "deny" },
    ...typing(V.type, V.typed), { at: V.send, kind: "send" }, { at: V.page, kind: "request" }, { at: V.once, kind: "click" }, { at: V.once + 8, kind: "allow" }, { at: V.file + 12, kind: "edit" },
    { at: X.page, kind: "request" }, { at: X.once, kind: "click" }, { at: X.once + 8, kind: "allow" }, { at: X.passed, kind: "success" },
    { at: N.page, kind: "request" }, { at: N.once, kind: "click" }, { at: N.once + 8, kind: "allow" }, { at: N.stored, kind: "success" },
    { at: K.page, kind: "request" }, { at: K.once, kind: "click" }, { at: K.once + 8, kind: "allow" }, { at: K.dot, kind: "tick" }, { at: K.consent, kind: "open" }, { at: K.tick, kind: "toggle" },
    { at: O.deny, kind: "deny" }, { at: O.once, kind: "tick" }, { at: O.session, kind: "tick" }, { at: O.closed, kind: "error" },
  ],
};
