import { at, typing, type Plan } from "../../lib/timeline.ts";

/** The frames that picture and sound share. */
export const T = {
  window: at("act.install", 0.95),
  type: at("act.install", 1.75), typed: at("act.install", 2.35), found: at("act.install", 2.5),
  install: at("act.install", 3.7), installed: at("act.install", 4.45),

  folder: at("act.trust", 0.2), trustAsk: at("act.trust", 0.75), trust: at("act.trust", 3.5),

  icon: at("act.click", 1.5), activate: at("act.click", 3.7), active: at("act.click", 4.0),

  openCc: at("act.check", 1.35), name: at("act.check", 2.5), ready: at("act.check", 4.2),

  split: at("act.one", 0), tryNotes: at("act.one", 1.75), cancel: at("act.one", 4.5), still: at("act.one", 5.2),
  apart: at("act.where", 0),

  homes: [0, 1, 2, 3].map((i) => at("act.where", 0.45 + i * 0.16)), leave: at("act.where", -0.34),
};

export const plan: Plan = {
  sounds: [
    { at: at("act.install"), kind: "turn" }, { at: T.window, kind: "move" }, ...typing(T.type, T.typed),
    { at: T.install, kind: "click" }, { at: T.installed, kind: "success" },
    { at: T.trustAsk, kind: "open" }, { at: T.trust, kind: "click" },
    { at: T.icon, kind: "click" }, { at: T.activate, kind: "click" }, { at: T.active, kind: "connect" },
    { at: T.openCc, kind: "click" }, { at: T.openCc + 4, kind: "open" }, { at: T.name, kind: "tick" }, { at: T.ready, kind: "tick" },
    { at: T.split, kind: "move" }, { at: T.tryNotes, kind: "click" }, { at: T.tryNotes + 6, kind: "open" }, { at: T.cancel, kind: "click" },
    { at: T.apart, kind: "move" }, ...T.homes.map((f) => ({ at: f, kind: "tick" as const })), { at: T.leave, kind: "move" },
  ],
};
