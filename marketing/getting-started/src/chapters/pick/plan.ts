import { at, type Plan } from "../../lib/timeline.ts";

/** When each row opens; the first one opens again for the start. */
export const T = {
  say: at("pick.routes", 1.35), rows: at("pick.routes", 1.05), open: [at("pick.routes", 1.9), at("pick.routes", 5.5), at("pick.routes", 9.4), at("pick.routes", 13)],
  start: at("pick.routes", 16.5), leave: at("pick.routes", -0.26),
};

export const plan: Plan = {
  sounds: [
    { at: at("pick.routes", 0.1), kind: "turn" }, ...T.open.map((f) => ({ at: f, kind: "tick" as const })), { at: T.start, kind: "connect" }, { at: T.leave, kind: "move" },
  ],
};
