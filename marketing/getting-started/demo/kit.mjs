/* global Buffer */
// An isolated VS Code window with the real extension, and real MCP clients. Nothing here reads or changes the owner's own editor,
// CodeMCP state or browser, and no public tunnel is ever opened.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import process from "node:process";
import { URL, URLSearchParams } from "node:url";
import * as forms from "../../../integration-tests/visual/dr5-kit.mjs";
import * as h from "../../../integration-tests/visual/harness.mjs";
import { goto } from "../../../integration-tests/visual/nav.mjs";

export { h };
const { sleep } = h;

/** Finders for expressions run in a webview: S (selector), T (exact text), up (nearest ancestor at least `w` wide). */
const FIND = `
  const box = (e) => e.getBoundingClientRect();
  const seen = (e) => box(e).width > 0 && box(e).height > 0;
  const words = (e) => (e.innerText ?? e.textContent ?? "").replace(/\\s+/g, " ").trim();
  const S = (s, n = 0) => [...document.querySelectorAll(s)].filter(seen).at(n);
  const all = (test, scope) => [...(scope ?? document.body).querySelectorAll("*")].filter((e) => seen(e) && test(words(e)));
  const small = (list) => list.sort((a, b) => box(a).width * box(a).height - box(b).width * box(b).height)[0];
  const T = (t, scope) => small(all((w) => w === t, scope));
  const up = (e, w) => { while (e && box(e).width < w) e = e.parentElement; return e; };
`;

export const DIALOG = "S('[role=alertdialog],[role=dialog]')";
export const button = (label, scope) => `[...(${scope ?? "document"}).querySelectorAll('button')].filter(seen).find((e) => words(e) === ${JSON.stringify(label)})`;

/** Which webview an expression runs in. */
const FRAME = { side: "!!document.querySelector('.sb')", page: "!!document.querySelector('#page-title')", ask: "!!document.querySelector('.cc-decision-page')" };

export async function frame(ed, kind, ms = 25000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const session = await h.pageSession(ed, undefined, FRAME[kind]).catch(() => undefined);
    if (session) return session;
  }
  throw new Error(`no ${kind} webview`);
}
/** Runs an expression (with the finders above) in a webview. */
export async function inside(ed, kind, expression) {
  const session = await frame(ed, kind);
  try { return await session.eval(`(() => { ${FIND} return (${expression}); })()`); } finally { session.close(); }
}
/** Presses a control of a webview; the click is deferred because it can close the page that has to answer. */
export async function press(ed, kind, find, wait = 900) {
  const pressed = await inside(ed, kind, `(() => { const e = ${find}; if (!e || e.disabled) return false; setTimeout(() => e.click(), 30); return true; })()`);
  if (!pressed) throw new Error(`nothing to press: ${find}`);
  await sleep(wait);
}

/**
 * An editor with its own profile, extensions, CodeMCP state and project folder, active and with OAuth on for `host`. The name must not
 * end in trycloudflare.com: the gateway drops such a stored address and opens a real tunnel. With any other it only listens locally.
 */
export async function open(folder, host, port) {
  if (host.endsWith("trycloudflare.com")) throw new Error("this would open a public tunnel");
  const vsix = process.env.CODEMCP_FILM_VSIX;
  const ed = await h.launch({
    vscodeExe: h.vscodeExePath("1.151.1"), folder, width: 1440, height: 1800,
    ...(vsix ? { vsix } : { extensionDevelopmentPath: join(h.root, "extensions/codemcp") }),
    seed: ({ state }) => {
      mkdirSync(join(state, "oauth"), { recursive: true });
      writeFileSync(join(state, "oauth", "config.json"), JSON.stringify({ enabled: true, publicUrl: `https://${host}`, port }));
    },
    settings: { "codemcp.language": "en", "codemcp.mcp.mode": "code", "codemcp.localHttp.enabled": false, "codemcp.terminal.reveal": "always", "terminal.integrated.gpuAcceleration": "off" },
  });
  try {
    await sleep(5000);
    await h.openActivity(ed, "CodeMCP");
    await press(ed, "side", button("Activate here"));
    await h.waitFor(ed, "document.body.innerText.includes('CodeMCP: active here')", 20000, "activation");
    await center(ed, "authentication");
    for (let i = 0; i < 40 && !(await inside(ed, "page", "words(document.body)")).includes("OAuth: Ready"); i++) await sleep(500);
    if (!(await inside(ed, "page", "words(document.body)")).includes(`https://${host}/mcp`)) throw new Error("the gateway does not use the example address: stopping");
    await forms.closeAll(ed);
  } catch (error) { await h.close(ed); throw error; }
  return ed;
}

/** Control Center on a page, and on one of its tabs. */
export async function center(ed, route, tab) {
  await forms.command(ed, "CodeMCP: Open Control Center");
  await goto(ed, route);
  await sleep(900);
  if (!tab) return;
  const find = `[...document.querySelectorAll('main .cc-tabs [data-key]')].find((e) => e.dataset.key.endsWith(":${tab}"))`;
  for (let i = 0; i < 5; i++) {
    if (await inside(ed, "page", `${find}?.matches('[aria-selected=true], [aria-current], [data-state=active], [data-active=true]')`)) return;
    await inside(ed, "page", `(() => { const e = ${find}; if (!e) return 0; for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) e.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, button: 0 })); return 1; })()`);
    await sleep(1200);
  }
  // The overview of Connections has no tab bar at all.
  if (!await inside(ed, "page", "!!S('main .cc-tabs')")) return;
  throw new Error(`the tab ${tab} did not open: ${await inside(ed, "page", `${find}?.outerHTML`)}`);
}

export const freePort = () => new Promise((done) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });

// ---- an MCP client -------------------------------------------------------------------------------------------------------------

/** One HTTP request to a local port under another host name (what a tunnel does). */
export function request(port, host, { method = "GET", path, headers = {}, body }) {
  return new Promise((done, fail) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers: { ...headers, host, ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }) } }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString("utf8") }));
    });
    r.on("error", fail);
    r.end(body);
  });
}

/** A real MCP session. `call` runs one CodeMCP tool the way a chat does in Code mode: through `execute`. */
export async function mcpClient({ port, host, token, name }) {
  let session;
  let id = 0;
  const send = async (method, params, notify = false) => {
    const r = await request(port, host, {
      method: "POST", path: "/mcp",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id: ++id }), method, params }),
    });
    session = r.headers["mcp-session-id"] ?? session;
    if (notify) return undefined;
    const event = r.text.split("\n").filter((l) => l.startsWith("data:")).at(-1);
    if (r.status >= 400) return { error: { status: r.status, message: r.text } };
    return JSON.parse(event ? event.slice(5) : r.text);
  };
  await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1.0" } });
  await send("notifications/initialized", {}, true);
  await send("tools/list", {});
  const execute = (tool, args) => send("tools/call", { name: "execute", arguments: { action: "call", tool, args } });
  return {
    async call(tool, args) {
      let r = await execute(tool, args);
      // An approval nobody has answered yet is parked; the reply tells the client to collect it with `wait`.
      for (let s = r.result?.structuredContent; s?.approvalId && ["pending_approval", "pending", "running"].includes(s.status); s = r.result?.structuredContent) r = await execute("wait", { action: "approval", approvalId: s.approvalId });
      return r;
    },
  };
}


const base64 = (bytes) => bytes.toString("base64url");

/** An OAuth client that registers itself and signs in with PKCE, as hosted chats do. */
export function oauthClient(port, host, name, redirect) {
  const at = (path, options) => request(port, host, { path, ...options });
  let id;
  return async (scope) => {
    id ??= JSON.parse((await at("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).text).client_id;
    const verifier = base64(randomBytes(32));
    const resource = `https://${host}/mcp`;
    const query = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: redirect, code_challenge: base64(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state: base64(randomBytes(12)), scope, resource });
    const first = await at(`/authorize?${query}`);
    const cookie = (first.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
    const status = /url=([^"']+)/.exec(first.text)?.[1]?.replaceAll("&amp;", "&");
    if (!status) throw new Error(`no waiting page: ${first.status} ${first.text.slice(0, 300)}`);
    return async () => {
      for (let i = 0; i < 60; i++) {
        const { pathname, search } = new URL(status, `https://${host}`);
        const { location } = (await at(pathname + search, { headers: { cookie } })).headers;
        if (location) {
          const code = new URL(location).searchParams.get("code");
          const answer = JSON.parse((await at("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect, client_id: id, resource }).toString() })).text);
          return mcpClient({ port, host, token: answer.access_token, name });
        }
        await sleep(500);
      }
      throw new Error("the sign-in was never answered");
    };
  };
}
