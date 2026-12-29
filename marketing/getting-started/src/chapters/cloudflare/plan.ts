import { at, typing, type Plan } from "../../lib/timeline.ts";

export const T = {
  // The token: made in Cloudflare, one part of a command, carried into CodeMCP.
  say: at("cf.token", 1.35), tokenIn: at("cf.token", 0.9), newTunnel: at("cf.token", 2.5), name: at("cf.token", 2.8), nameEnd: at("cf.token", 3.3), made: at("cf.token", 4), closer: at("cf.token", 5.2), dont: at("cf.token", 6.1), pick: at("cf.token", 7.5), picked: at("cf.token", 8.2), slip: at("cf.token", 8.7), tokenOut: at("cf.token", -0.3),
  // Named: the token and the form in CodeMCP, the route in Cloudflare, the check in the chat.
  namedIn: at("cf.token", -0.2), first: at("cf.named", 0.4), token: at("cf.named", 1.2), paste: at("cf.named", 2), tokenOk: at("cf.named", 3), editForm: at("cf.named", 3.9),
  host: at("cf.named", 4.4), hostEnd: at("cf.named", 4.9), who: at("cf.named", 5.6), whoOauth: at("cf.named", 6.3), review: at("cf.named", 7.2), apply: at("cf.named", 9.6), namedOut: at("cf.named", -0.3),
  dashIn: at("cf.named", -0.2), hostname: at("cf.dash", 1.5), service: at("cf.dash", 2.9), add: at("cf.dash", 4.6), dashOut: at("cf.dash", -0.3),
  checkIn: at("cf.dash", -0.2), on: at("cf.check", 0.7), enable: at("cf.check", 2.9), ready: at("cf.check", 3.1), copy: at("cf.check", 3.6), split: at("cf.check", 3.8), ways: at("cf.check", 3.9), ask: at("cf.check", 4.4), answer: at("cf.check", 5.3), back: at("cf.check", 4.7), checkOut: at("cf.check", -0.3),
  // Quick with a Bearer token, then the two addresses side by side.
  quickIn: at("cf.check", -0.2), start: at("cf.quick", 1.1), startOk: at("cf.quick", 3.3), limit: at("cf.quick", 4), read: at("cf.quick", 4.7), edit: at("cf.quick", 5.4), quickOut: at("cf.quick", -0.3),
  bearer: at("cf.quick", -0.15), oauth: at("cf.oauth", 0.9), oauthEdit: at("cf.oauth", 2.2), twoOut: at("cf.oauth", -0.26),
};

const click = (f: number) => ({ at: f, kind: "click" as const });

export const plan: Plan = {
  sounds: [
    { at: at("cf.token", 0.1), kind: "turn" }, click(T.newTunnel), ...typing(T.name, T.nameEnd), click(T.made), { at: T.made + 10, kind: "open" }, { at: T.closer + 40, kind: "tick" }, { at: T.picked, kind: "tick" }, { at: T.namedIn, kind: "move" }, click(T.token), { at: T.token + 6, kind: "open" }, { at: T.paste, kind: "key" }, click(T.tokenOk), click(T.editForm), ...typing(T.host, T.hostEnd), click(T.who), click(T.whoOauth), click(T.review), { at: T.review + 6, kind: "open" },
    click(T.apply), { at: T.dashIn, kind: "move" }, { at: T.hostname, kind: "tick" }, { at: T.service, kind: "tick" }, click(T.add), { at: T.add + 12, kind: "success" },
    { at: T.on, kind: "toggle" }, { at: T.on + 6, kind: "open" }, click(T.enable), { at: T.ready, kind: "connect" }, click(T.copy), { at: T.split, kind: "move" }, { at: T.ask, kind: "send" }, { at: T.answer, kind: "success" },
    { at: T.quickIn, kind: "move" }, click(T.start), { at: T.start + 6, kind: "open" }, click(T.startOk), { at: T.startOk + 14, kind: "connect" }, { at: T.read + 26, kind: "success" }, { at: T.edit + 26, kind: "deny" },
    { at: T.bearer, kind: "tick" }, { at: T.oauth, kind: "tick" }, { at: T.oauthEdit, kind: "success" },
  ],
};
