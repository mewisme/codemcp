import { at, type Plan } from "../../lib/timeline.ts";

export const T = {
  say: at("rec.fail", 1.35), chat: at("rec.fail", 0.9), ask: at("rec.fail", 1.7), fail: at("rec.fail", 2.3), look: at("rec.fail", 3.1), activate: at("rec.fail", 4.6), back: at("rec.fail", 5.3), retry: at("rec.fail", 5.6), works: at("rec.fail", 6.2), away: at("rec.fail", -0.3),
  // A tunnel that keeps trying: open Technical details, reconnect, and what helps on the other connections.
  stuck: at("rec.fail", -0.2), minutes: at("rec.reconnect", 0.5), minutesEnd: at("rec.reconnect", 2.2), details: at("rec.reconnect", 2.9), reconnect: at("rec.reconnect", 4), ready: at("rec.reconnect", 4.8), also: at("rec.reconnect", 5.5), stuckOut: at("rec.reconnect", -0.3),
  page: at("rec.reconnect", -0.2), lamps: at("rec.revoke", 0.3), revoke: at("rec.revoke", 1.3), revoked: at("rec.revoke", 3.8),
  sign: at("rec.stop", 0), off: at("rec.stop", 0.7), save: at("rec.stop", 1.3), apply: at("rec.stop", 2.9), closed: at("rec.stop", 3), others: at("rec.stop", 3.3), leave: at("rec.stop", -0.26),
};

const click = (f: number) => ({ at: f, kind: "click" as const });

export const plan: Plan = {
  sounds: [
    { at: at("rec.fail", 0.1), kind: "turn" }, { at: T.ask, kind: "send" }, { at: T.fail, kind: "error" }, { at: T.look, kind: "move" }, click(T.activate), { at: T.activate + 10, kind: "connect" }, { at: T.retry, kind: "send" }, { at: T.works, kind: "success" },
    { at: T.stuck, kind: "move" }, click(T.details), click(T.reconnect), { at: T.ready, kind: "connect" }, { at: T.also, kind: "tick" }, { at: T.page, kind: "move" }, click(T.revoke), { at: T.revoke + 6, kind: "open" }, click(T.revoked), { at: T.revoked + 12, kind: "deny" },
    { at: T.off, kind: "toggle" }, click(T.save), { at: T.save + 6, kind: "open" }, click(T.apply), { at: T.closed + 6, kind: "deny" }, { at: T.others, kind: "move" },
  ],
};
