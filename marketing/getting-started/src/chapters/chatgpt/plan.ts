import { at, beat, typing, type Plan } from "../../lib/timeline.ts";

/** Every shared moment of the chapter; most are clicks. */
export const T = {
  plan: { from: at("gpt.plan"), enter: at("gpt.plan", 1), plus: at("gpt.plan", 3), look: at("gpt.plan", 3.9), fork: at("gpt.plan", 3.4), leave: at("gpt.plan", -0.4) },
  platform: {
    from: at("gpt.platform"), made: at("gpt.platform", 1.1), copyId: at("gpt.platform", 2.5), keys: at("gpt.platform", 2.8), form: at("gpt.platform", 4), restricted: at("gpt.platform", 5),
    rights: at("gpt.platform", 5.8), create: at("gpt.platform", 7), copyKey: at("gpt.platform", 8.2), leave: at("gpt.platform", -0.3),
  },
  codemcp: {
    from: at("gpt.codemcp"), setup: at("gpt.codemcp", 1.7), id: at("gpt.codemcp", 2.7), idOk: at("gpt.codemcp", 3.9), keyDialog: at("gpt.codemcp", 4.15), key: at("gpt.codemcp", 4.9), keyOk: at("gpt.codemcp", 6.2),
    connected: at("gpt.codemcp", 6.9), leave: at("gpt.codemcp", -0.3),
  },
  add: {
    from: at("gpt.add"), menu: at("gpt.add", 1.2), form: at("gpt.add", 1.9), tunnel: at("gpt.add", 2.8), list: at("gpt.add", 3.5), choose: at("gpt.add", 4.2), auth: at("gpt.add", 4.4), accept: at("gpt.add", 5.9), create: at("gpt.add", 6.9),
    install: at("gpt.add", 7.7), newChat: at("gpt.add", 9.05), leave: at("gpt.add", -0.3),
  },
  ask: {
    from: at("gpt.ask"), type: at("gpt.ask", 0.6), typed: at("gpt.ask", 1.5), send: at("gpt.ask", 1.8), info: at("gpt.ask", 2.1), infoOk: at("gpt.ask", 2.5), read: at("gpt.ask", 2.7), readOk: at("gpt.ask", 3.1), answer: at("gpt.ask", 3.3),
    noPage: at("gpt.ask", 1.6), mode: at("gpt.ask", 2.4), goOn: at("gpt.ask", 4.2), leave: at("gpt.ask", -0.3), to: beat("gpt.ask").to,
  },
};

const { plan: entry, platform, codemcp, add, ask } = T;

export const plan: Plan = {
  sounds: [
    { at: entry.enter, kind: "move" }, { at: entry.plus, kind: "click" }, { at: entry.leave, kind: "move" }, { at: platform.copyId, kind: "click" }, { at: platform.form, kind: "click" }, { at: platform.restricted, kind: "click" }, { at: platform.rights, kind: "toggle" },
    { at: platform.create, kind: "click" }, { at: platform.copyKey, kind: "click" }, { at: codemcp.from, kind: "move" }, { at: codemcp.setup, kind: "click" }, { at: codemcp.id, kind: "key" }, { at: codemcp.idOk, kind: "click" }, { at: codemcp.key, kind: "key" },
    { at: codemcp.keyOk, kind: "click" }, { at: codemcp.connected, kind: "connect" }, { at: add.menu, kind: "click" }, { at: add.form, kind: "click" }, { at: add.tunnel, kind: "toggle" }, { at: add.list, kind: "click" }, { at: add.choose, kind: "click" },
    { at: add.accept, kind: "toggle" }, { at: add.create, kind: "click" }, { at: add.install, kind: "click" }, { at: add.newChat, kind: "click" }, ...typing(ask.type, ask.typed), { at: ask.send, kind: "send" }, { at: ask.infoOk, kind: "tick" }, { at: ask.readOk, kind: "tick" },
    { at: ask.answer + 20, kind: "success" },
  ],
};
