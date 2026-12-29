import { at, beat, type Plan } from "../../lib/timeline.ts";

/** Every shared moment of the chapter; most are clicks. */
export const T = {
  add: { enter: at("oth.add", 1.05), form: at("oth.add", 2.2), name: at("oth.add", 3), url: at("oth.add", 4), oauth: at("oth.add", 5.4), connect: at("oth.add", 6.7), signIn: at("oth.add", 7.3), codes: at("oth.add", 8.2) },
  ask: {
    from: at("oth.ask"), scroll: at("oth.ask", 0.1), approve: at("oth.ask", 1.7), chat: at("oth.ask", 2.1), send: at("oth.ask", 2.3), tool: at("oth.ask", 2.6), toolOk: at("oth.ask", 3.1), answer: at("oth.ask", 3.2), goOn: at("oth.ask", 2.1),
    leave: at("oth.ask", -0.3), to: beat("oth.ask").to,
  },
};

const { add, ask } = T;

export const plan: Plan = {
  sounds: [
    { at: add.enter, kind: "move" }, { at: add.form, kind: "click" }, { at: add.name, kind: "key" }, { at: add.url, kind: "key" }, { at: add.oauth, kind: "toggle" }, { at: add.connect, kind: "click" }, { at: add.signIn, kind: "request" },
    { at: add.codes + 12, kind: "tick" }, { at: ask.approve, kind: "click" }, { at: ask.approve + 8, kind: "allow" }, { at: ask.chat, kind: "connect" }, { at: ask.toolOk, kind: "tick" }, { at: ask.answer + 16, kind: "success" },
  ],
};
