import { at, typing, type Plan } from "../../lib/timeline.ts";

/** Every shared moment of the chapter: picture and sound read the same frames. */
export const T = {
  /** The chapter title leaves the empty stage. */
  open: at("bld.back", 1.2), activate: at("bld.back", 1.8), active: at("bld.back", 3.95),

  clients: at("bld.grant", 0.3), revoke: at("bld.grant", 1.3), confirm: at("bld.grant", 3.5), toClaude: at("bld.grant", 3.8), connect: at("bld.grant", 4.8),
  consent: at("bld.grant", 5), same: at("bld.grant", 5.7), compared: at("bld.grant", 7.25), clear: at("bld.grant", 8.4), keep: at("bld.grant", 8.6), approve: at("bld.grant", 11.2), chat: at("bld.grant", 11.45),

  typeFrom: at("bld.ask", 0.5), typeTo: at("bld.ask", 2.4), send: at("bld.ask", 2.8), readBoard: at("bld.ask", 3.3), readBoardOk: at("bld.ask", 3.9),
  readFilter: at("bld.ask", 4.3), readFilterOk: at("bld.ask", 4.9), say: at("bld.ask", 5.1),

  filter: at("bld.filter", 0.75), user: at("bld.filter", 2.4), allowFilter: at("bld.filter", 5.9), filterDone: at("bld.filter", 6.3),

  board: at("bld.board", 0.3), button: at("bld.board", 0.9), restores: at("bld.board", 2.8), saves: at("bld.board", 3.4), explain: at("bld.board", 4.8),
  before: at("bld.board", 5.5), after: at("bld.board", 6), kept: at("bld.board", 6.5), back: at("bld.board", 9.8), allowBoard: at("bld.board", 11.1), boardDone: at("bld.board", 11.5),

  tests: at("bld.tests", 0.2), names: at("bld.tests", 1.3), allowTests: at("bld.tests", 5), testsDone: at("bld.tests", 5.4),
  run: at("bld.run", 0.1), command: at("bld.run", 0.7), directory: at("bld.run", 1.2), allowRun: at("bld.run", 3.1), terminal: at("bld.run", 3.45), lines: at("bld.run", 3.9), pass: at("bld.run", 5.4),

  browser: at("bld.use", 0), mine: at("bld.use", 4.4), three: at("bld.use", 5.1),
  reload: at("bld.refresh", 1.3), blank: at("bld.refresh", 1.38), loaded: at("bld.refresh", 2), still: at("bld.refresh", 2.2), joy: at("bld.refresh", 4.2),
  result: at("bld.result", 0), answer: at("bld.result", 0.5), leave: at("bld.result", -0.3),
  ways: [0.15, 0.35, 0.55, 0.75, 1].map((s) => at("bld.explore", s)),
};

export const plan: Plan = {
  sounds: [
    { at: T.activate, kind: "click" }, { at: T.activate + 5, kind: "open" }, { at: T.active, kind: "click" }, { at: T.active + 6, kind: "connect" }, { at: T.revoke, kind: "click" }, { at: T.revoke + 5, kind: "open" }, { at: T.confirm, kind: "click" },
    { at: T.toClaude, kind: "move" }, { at: T.connect, kind: "click" }, { at: T.consent + 24, kind: "request" }, { at: T.same + 20, kind: "tick" }, { at: T.clear, kind: "toggle" },
    { at: T.approve, kind: "allow" }, { at: T.approve + 14, kind: "auth" },
    ...typing(T.typeFrom, T.typeTo), { at: T.send, kind: "send" }, { at: T.readBoardOk, kind: "tick" }, { at: T.readFilterOk, kind: "tick" },
    { at: T.filter + 10, kind: "request" }, { at: T.allowFilter, kind: "allow" }, { at: T.filterDone + 6, kind: "edit" },
    { at: T.board, kind: "request" }, { at: T.explain, kind: "move" }, { at: T.after, kind: "tick" }, { at: T.kept, kind: "tick" }, { at: T.back, kind: "move" },
    { at: T.allowBoard, kind: "allow" }, { at: T.boardDone + 6, kind: "edit" },
    { at: T.tests, kind: "request" }, { at: T.allowTests, kind: "allow" }, { at: T.testsDone + 6, kind: "edit" }, { at: T.run, kind: "request" }, { at: T.allowRun, kind: "allow" },
    { at: T.terminal, kind: "open" }, { at: T.pass, kind: "success" },
    { at: T.browser + 8, kind: "open" }, { at: T.mine, kind: "toggle" }, { at: T.mine + 44, kind: "tick" },
    { at: T.reload, kind: "refresh" }, { at: T.still, kind: "tick" }, { at: T.joy, kind: "success" }, { at: T.result, kind: "move" }, { at: T.answer, kind: "tick" }, ...T.ways.map((w) => ({ at: w, kind: "tick" as const })),
  ],
};
