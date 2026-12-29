import { at, beat, typing, type Plan } from "../../lib/timeline.ts";

/** Every shared moment of the chapter; the names say what happens then, most of them are clicks. */
export const T = {
  oauth: {
    enter: at("cl.oauth", 1.1), access: at("cl.oauth", 2.2), page: at("cl.oauth", 2.8), turnOn: at("cl.oauth", 3.7), save: at("cl.oauth", 4.5), dialog: at("cl.oauth", 4.55), apply: at("cl.oauth", 7.9),
    ready: at("cl.oauth", 8.15), say: at("cl.oauth", 4.7),
  },
  url: { from: at("cl.url"), look: at("cl.url", 0.4), copy: at("cl.url", 2.3), lift: at("cl.url", 2.5), leave: at("cl.url", 4) },
  add: {
    from: at("cl.add"), menu: at("cl.add", 1.1), form: at("cl.add", 1.8), focus: at("cl.add", 2.6), paste: at("cl.add", 3), next: at("cl.add", 4), detected: at("cl.add", 4.7), add: at("cl.add", 5.9),
    connect: at("cl.add", 7.2), leave: at("cl.add", 8),
  },
  code: { from: at("cl.code"), consent: at("cl.code", 0.5), mark: at("cl.code", 1.3), lift: at("cl.code", 1.9), compare: at("cl.code", 2.7), step: 11, match: at("cl.code", 4.3), leave: at("cl.code", 6.1) },
  scope: {
    from: at("cl.scope"), redirect: at("cl.scope", 0.6), words: [2.4, 2.7, 3, 3.3, 3.6].map((s) => at("cl.scope", s)), clear: { write: at("cl.scope", 4.5), execute: at("cl.scope", 5.2), network: at("cl.scope", 5.9) },
    only: at("cl.scope", 6.1), approve: at("cl.scope", 7.5), leave: at("cl.scope", 8.2),
  },
  ask: {
    from: at("cl.ask"), plus: at("cl.ask", 0.9), connectors: at("cl.ask", 1.4), toggle: at("cl.ask", 1.9), close: at("cl.ask", 2.2), type: at("cl.ask", 2.3), typed: at("cl.ask", 3), send: at("cl.ask", 3.2),
    prompt: at("cl.ask", 3.5), allow: at("cl.ask", 4.9), info: at("cl.ask", 5.05), infoOk: at("cl.ask", 5.35), again: at("cl.ask", 5.5), allowAgain: at("cl.ask", 6.4), read: at("cl.ask", 6.55), readOk: at("cl.ask", 7.1),
  },
  proof: { from: at("cl.proof"), answer: at("cl.proof", 0.7), name: at("cl.proof", 2), command: at("cl.proof", 3.2), leave: at("cl.proof", 5.7) },
  temp: { from: at("cl.temp"), restart: at("cl.temp", 0.9), fresh: at("cl.temp", 1.3), steps: [1.8, 2.5, 3.2].map((s) => at("cl.temp", s)), to: beat("cl.temp").to },
};

const { oauth, url, add, code, scope, ask, proof, temp } = T;

export const plan: Plan = {
  sounds: [
    { at: oauth.enter, kind: "move" }, { at: oauth.access, kind: "click" }, { at: oauth.page, kind: "click" }, { at: oauth.turnOn, kind: "toggle" }, { at: oauth.save, kind: "click" }, { at: oauth.dialog, kind: "open" },
    { at: oauth.apply, kind: "click" }, { at: oauth.ready, kind: "connect" }, { at: url.copy, kind: "click" },
    { at: add.from, kind: "move" }, { at: add.menu, kind: "click" }, { at: add.form, kind: "click" }, { at: add.paste, kind: "key" }, { at: add.next, kind: "click" }, { at: add.add, kind: "click" }, { at: add.connect, kind: "click" },
    { at: code.consent, kind: "request" }, ...[0, 2, 4, 6].map((i) => ({ at: code.compare + i * code.step, kind: "tick" as const })), { at: code.match, kind: "success" },
    ...Object.values(scope.clear).map((f) => ({ at: f, kind: "toggle" as const })), { at: scope.approve, kind: "click" }, { at: scope.approve + 8, kind: "allow" }, { at: scope.approve + 40, kind: "auth" },
    { at: ask.plus, kind: "click" }, { at: ask.connectors, kind: "click" }, { at: ask.toggle, kind: "toggle" }, ...typing(ask.type, ask.typed), { at: ask.send, kind: "send" }, { at: ask.allow, kind: "click" }, { at: ask.allowAgain, kind: "click" },
    { at: ask.infoOk, kind: "tick" }, { at: ask.readOk, kind: "tick" }, { at: proof.name, kind: "tick" }, { at: proof.command, kind: "success" }, { at: temp.restart, kind: "refresh" }, ...temp.steps.map((f) => ({ at: f, kind: "tick" as const })),
  ],
};
