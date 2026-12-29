import { at, beat, type Plan } from "../../lib/timeline.ts";

/** Every shared moment of the chapter; most are clicks. */
export const T = {
  local: { enter: at("br.local", 1.1), on: at("br.local", 2.9), copy: at("br.local", 4.5), lift: at("br.local", 4.65) },
  create: {
    from: at("br.create"), name: at("br.create", 1), expiry: at("br.create", 1.8), local: at("br.create", 2.7), read: at("br.create", 4), press: at("br.create", 5.8), review: at("br.create", 5.95), confirm: at("br.create", 8.5), secret: at("br.create", 8.75),
  },
  once: {
    from: at("br.once"), split: at("br.once", 0.1), url: at("br.once", 0.95), copy: at("br.once", 1.5), focus: at("br.once", 2.5), paste: at("br.once", 2.9), save: at("br.once", 3.8), close: at("br.once", 4.9), list: at("br.once", 5.4),
  },
  check: {
    ask: at("br.once", 5.6), tool: at("br.once", 6), toolOk: at("br.once", 6.5), answer: at("br.once", 6.7), used: at("br.once", 6.6), edit: at("br.check", 1.5), write: at("br.check", 2.9), execute: at("br.check", 3.5),
    goOn: at("br.check", 1.9), leave: at("br.check", -0.3), to: beat("br.check").to,
  },
};

const { local, create, once, check } = T;

export const plan: Plan = {
  sounds: [
    { at: local.enter, kind: "move" }, { at: local.on, kind: "click" }, { at: local.on + 8, kind: "connect" }, { at: local.copy, kind: "click" }, { at: create.from, kind: "open" },
    ...[create.name, create.expiry, create.local, create.read].map((f) => ({ at: f, kind: "tick" as const })), { at: create.press, kind: "click" }, { at: create.review, kind: "open" }, { at: create.confirm, kind: "click" },
    { at: once.split, kind: "move" }, { at: once.copy, kind: "click" }, { at: once.focus, kind: "click" }, { at: once.paste, kind: "key" }, { at: once.save, kind: "click" }, { at: once.save + 6, kind: "connect" }, { at: once.close, kind: "click" },
    { at: check.toolOk, kind: "tick" }, { at: check.answer + 16, kind: "success" }, { at: check.edit, kind: "click" }, { at: check.write, kind: "toggle" }, { at: check.execute, kind: "toggle" },
  ],
};
