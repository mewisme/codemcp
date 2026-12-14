/* global fetch */
// A generic OAuth client for the gateway's development loopback origin (dynamic client registration + PKCE, exactly what a
// connector does), and the seed the gateway reads at start-up to enable that origin. Shared by oauth.mjs and responsive.mjs.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { sleep } from "./harness.mjs";

const assert = (c, m) => { if (!c) throw new Error(m); };
export const freePort = () => new Promise((ok, fail) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); s.on("error", fail); });

/** The settings file the gateway reads at start-up (pass to harness.launch as `seed`). */
export const oauthSeed = (origin, port) => ({ state }) => { mkdirSync(join(state, "oauth"), { recursive: true }); writeFileSync(join(state, "oauth", "config.json"), JSON.stringify({ enabled: true, publicUrl: origin, port, devLoopback: true })); };

export function oauthClient(ORIGIN) {
  const b64 = (b) => b.toString("base64url");
let discovery;
const discover = async () => {
  const prm = await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json();
  const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  return { prm, as };
};
/** Registers a client and starts an authorization; resolves to a handle whose `outcome()` is the redirect the owner's decision produced. */
async function authorize(name, scope) {
  discovery ??= await discover();
  const { prm, as } = discovery;
  const redirect = "http://127.0.0.1:9/cb";
  const reg = await (await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }) })).json();
  assert(reg.client_id, `registration: ${JSON.stringify(reg)}`);
  const verifier = b64(randomBytes(32));
  const state = b64(randomBytes(12));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: b64(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state, scope, resource: prm.resource });
  const r1 = await fetch(`${as.authorization_endpoint}?${q}`, { redirect: "manual" });
  const cookie = (r1.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const status = (await r1.text()).match(/url=([^"']+)/)?.[1]?.replace(/&amp;/g, "&");
  assert(status, `the authorization answered with a waiting page (HTTP ${r1.status})`);
  const outcome = async (ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const s = await fetch(new URL(status, ORIGIN), { redirect: "manual", headers: { cookie } });
      const loc = s.headers.get("location");
      if (loc) return new URL(loc);
      await sleep(500);
    }
    return undefined;
  };
  const token = async (code) => (await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect, client_id: reg.client_id, resource: prm.resource }) })).json();
  return { outcome, token, state, resource: prm.resource };
}
const callTool = async (tok, name, args) => {
  const { prm } = discovery;
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tok}` };
  const init = await fetch(prm.resource, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "visual", version: "0" } } }) });
  const session = init.headers.get("mcp-session-id");
  const hh = { ...h, ...(session ? { "mcp-session-id": session } : {}) };
  await fetch(prm.resource, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const r = await fetch(prm.resource, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) });
  const t = await r.text();
  return { status: r.status, www: r.headers.get("www-authenticate"), body: t.slice(0, 600) };
};


  return { discover, authorize, callTool };
}
