/* global fetch */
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
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-parent", version: "0" } });
await rpc("notifications/initialized", {}, true);
const call = async (n, a) => (await rpc("tools/call", { name: n, arguments: a })).result ?? {};
const agentId = process.argv[2];
const s = await call("agent_send", { agentId, message: process.env["LIVE_MESSAGE"] ?? "Follow-up: read line 1 of package.json is NOT needed. Instead use read_file to read only the first line of LICENSE (if absent, say so), report progress with agent_reasoning, and finish with agent_complete (status completed, one-sentence summary, resultMarkdown quoting that line)." });
console.log("SEND", JSON.stringify({ isError: s.isError ?? false, text: (s.content?.[0]?.text ?? "").slice(0, 200) }));
for (let i = 0; i < 40; i++) {
  const w = (await call("agent_wait", { agentId, timeoutMs: 20000 })).structuredContent ?? {};
  const line = `${w.state} turn=${w.turn} hist=${w.resultHistory?.length ?? 0} result=${w.result?.status ?? "-"}`;
  console.log("T", line);
  if (w.state === "idle" && w.turn >= 2 && w.result) {
    console.log("TURN2", JSON.stringify({ status: w.result.status, summary: w.result.summary, mdHead: (w.result.resultMarkdown ?? "").slice(0, 300), historyTurns: (w.resultHistory ?? []).map((h) => h.turn ?? h.status) }));
    break;
  }
  if (["failed", "cancelled", "interrupted", "unknown"].includes(w.state)) break;
  await new Promise((r) => setTimeout(r, 4000));
}
