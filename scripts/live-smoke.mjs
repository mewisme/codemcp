/* global fetch */
// Post-upgrade smoke against the real gateway: spawn one read-only managed child, wait until idle, print sanitized evidence, cancel.
import { readFileSync } from "node:fs";
import { join } from "node:path";
const ep = JSON.parse(readFileSync(join(process.env["LOCALAPPDATA"], "CodeMCP", "coordination", "mcp-endpoint.json"), "utf8"));
let id = 1, session = null;
async function rpc(method, params = {}, notify = false) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}` };
  if (session) headers["mcp-session-id"] = session;
  const r = await fetch(ep.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id: id++ }) }) });
  session = r.headers.get("mcp-session-id") ?? session;
  const t = await r.text();
  return notify ? null : JSON.parse(t);
}
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-smoke", version: "0" } });
await rpc("notifications/initialized", {}, true);
const call = async (n, a) => (await rpc("tools/call", { name: n, arguments: a })).result ?? {};
const s = await call("agent_spawn", { provider: "chatgpt-web", automation: "unattended", scopes: ["read"], prompt: "Harmless read-only smoke test. Do not modify anything. Read the first line of LICENSE with the CodeMCP read_file tool, report one short progress note with agent_reasoning, then finish with agent_complete (status completed, one-sentence summary, resultMarkdown quoting that line)." });
const agentId = s.structuredContent?.agentId ?? s.structuredContent?.id;
console.log("SPAWN", JSON.stringify({ isError: s.isError ?? false, agentId, text: (s.content?.[0]?.text ?? "").slice(0, 160) }));
if (!agentId) process.exit(2);
let seen = "";
for (let i = 0; i < 40; i++) {
  const w = (await call("agent_wait", { agentId, timeoutMs: 20000 })).structuredContent ?? {};
  const line = `${w.state} attempt=${w.attempt} turn=${w.turn} reason=${w.statusReason ?? "-"}`;
  if (line !== seen) console.log("S", line);
  seen = line;
  if (w.result || ["failed", "cancelled", "interrupted", "unknown"].includes(w.state)) {
    console.log("RESULT", JSON.stringify({ state: w.state, status: w.result?.status, provenance: w.result?.provenance, summary: w.result?.summary, mdBytes: (w.result?.resultMarkdown ?? "").length }));
    break;
  }
  await new Promise((r) => setTimeout(r, 3000));
}
const c = (await call("agent_cancel", { agentId })).structuredContent ?? {};
console.log("CANCEL", JSON.stringify({ state: c.state, confirmed: c.confirmed }));
