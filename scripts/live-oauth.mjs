/* global fetch */
// Generic OAuth client (DCR + PKCE S256) against a real HTTPS MCP origin; the owner approves in the editor.
// Prints sanitized evidence only (no tokens). Usage: node scripts/live-oauth.mjs https://host
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
const origin = process.argv[2];
const b64 = (b) => b.toString("base64url");
const prm = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json();
const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
console.log("DISCOVERY", JSON.stringify({ resource: prm.resource, issuer: as.issuer, s256: as.code_challenge_methods_supported, iss: as.authorization_response_iss_parameter_supported, cimd: as.client_id_metadata_document_supported, dcr: Boolean(as.registration_endpoint) }));
const unauth = await fetch(prm.resource, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
console.log("UNAUTH", unauth.status, unauth.headers.get("www-authenticate")?.slice(0, 120));
let resolveCb;
const cb = new Promise((r) => (resolveCb = r));
const srv = createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  res.end("ok");
  resolveCb(u.searchParams);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const redirect = `http://127.0.0.1:${srv.address().port}/cb`;
const reg = await (await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "live-generic-client", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json();
console.log("DCR", JSON.stringify({ ok: Boolean(reg.client_id), secret: "client_secret" in reg }));
const verifier = b64(randomBytes(32));
const state = b64(randomBytes(12));
const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: b64(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state, scope: "read", resource: prm.resource });
// No cookie jar needed beyond the binding cookie: follow the waiting page's refresh by polling the status URL.
const r1 = await fetch(`${as.authorization_endpoint}?${q}`, { redirect: "manual" });
const cookie = (r1.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const html = await r1.text();
const status = html.match(/url=([^"']+)/)?.[1]?.replace(/&amp;/g, "&");
console.log("AUTHORIZE", r1.status, "waiting-page", Boolean(status), "csp", Boolean(r1.headers.get("content-security-policy")));
console.log("WAITING_FOR_OWNER_APPROVAL");
let location = null;
for (let i = 0; i < 90 && !location; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const s = await fetch(new URL(status, origin), { redirect: "manual", headers: { cookie } });
  location = s.headers.get("location");
}
if (!location) { console.log("NO_REDIRECT (denied or timed out)"); process.exit(3); }
await fetch(location).catch(() => {});
const params = await cb;
console.log("CALLBACK", JSON.stringify({ hasCode: params.has("code"), stateOk: params.get("state") === state, iss: params.get("iss") === as.issuer, error: params.get("error") }));
const tok = await (await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: params.get("code"), code_verifier: verifier, redirect_uri: redirect, client_id: reg.client_id, resource: prm.resource }) })).json();
console.log("TOKEN", JSON.stringify({ ok: Boolean(tok.access_token), scope: tok.scope, refresh: Boolean(tok.refresh_token), type: tok.token_type }));
let id = 1, session = null;
const mcp = async (method, params = {}, token = tok.access_token) => {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` };
  if (session) headers["mcp-session-id"] = session;
  const r = await fetch(prm.resource, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }) });
  session = r.headers.get("mcp-session-id") ?? session;
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch { /* not json */ }
  return { status: r.status, www: r.headers.get("www-authenticate")?.slice(0, 140), j };
};
await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-generic", version: "0" } });
await fetch(prm.resource, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok.access_token}`, "mcp-session-id": session ?? "" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
const list = await mcp("tools/list");
console.log("TOOLS_LIST", list.status, list.j?.error?.message, list.j?.result?.tools?.length, "write_file listed:", Boolean(list.j?.result?.tools?.some((t) => t.name === "write_file")));
// In code mode native tools are not public: they are called through execute.
const codeMode = Boolean(list.j?.result?.tools?.some((t) => t.name === "search"));
const callTool = (name, args) => mcp("tools/call", codeMode ? { name: "execute", arguments: { action: "call", tool: name, args } } : { name, arguments: args });
const info = await callTool("workspace_info", {});
console.log("WORKSPACE_INFO", info.status, info.j?.result?.isError ?? false);
const rd = await callTool("read_file", { path: "LICENSE", startLine: 1, endLine: 1 });
console.log("READ_FILE", rd.status, rd.j?.result?.isError ?? false, (rd.j?.result?.content?.[0]?.text ?? "").slice(0, 60).replace(/\n/g, " "));
const wr = await callTool("write_file", { path: "LIVE_OAUTH_SHOULD_NOT_EXIST.txt", content: "x" });
console.log("WRITE_FILE_WITH_READ_SCOPE", wr.status, wr.www);
const bad = await mcp("tools/list", {}, "not-a-token");
console.log("BAD_TOKEN", bad.status, bad.www);
console.log("REVOKE_NOW_IN_EDITOR");
for (let i = 0; i < 90; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const p = await mcp("tools/list");
  if (p.status === 401) { console.log("AFTER_REVOKE", p.status, p.www); break; }
}
srv.close();
process.exit(0);
