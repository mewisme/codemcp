/* global fetch */
// Live parent client for the managed ChatGPT Web agent test: talks to the REAL running gateway's local MCP endpoint
// (loopback bearer from the owner's state dir; the token is never printed). Prints sanitized state only.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ep = JSON.parse(readFileSync(join(process.env["LOCALAPPDATA"], "CodeMCP", "coordination", "mcp-endpoint.json"), "utf8"));
let id = 1;
let session = null;
async function rpc(method, params = {}, notify = false) {
  const body = { jsonrpc: "2.0", method, params, ...(notify ? {} : { id: id++ }) };
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}` };
  if (session) headers["mcp-session-id"] = session;
  const r = await fetch(ep.url, { method: "POST", headers, body: JSON.stringify(body) });
  const sid = r.headers.get("mcp-session-id");
  if (sid) session = sid;
  const t = await r.text();
  if (notify) return null;
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t.slice(0, 200), status: r.status };
  }
}
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-parent", version: "0" } });
await rpc("notifications/initialized", {}, true);
// In code mode native tools are not public: they are called through execute.
const codeMode = (await rpc("tools/list")).result?.tools?.some((t) => t.name === "search") === true;
const call = async (name, args) => {
  const r = await rpc("tools/call", codeMode ? { name: "execute", arguments: { action: "call", tool: name, args } } : { name, arguments: args });
  return r.result ?? r;
};
const sc = (r) => r.structuredContent ?? {};
const mode = process.argv[2] ?? "spawn";
const prompt =
  process.env["LIVE_PROMPT"] ??
  "This is a harmless read-only smoke test of CodeMCP managed agents. Do not modify anything. Use the CodeMCP workspace tools to read the first 5 lines of the file README.md, then report one short progress note with agent_reasoning, and finish with agent_complete (status completed, a one-sentence summary, and a Markdown report in resultMarkdown that quotes those first lines).";
if (mode === "spawn") {
  const s = await call("agent_spawn", { provider: "chatgpt-web", automation: "unattended", prompt, scopes: ["read"] });
  console.log("SPAWN", JSON.stringify({ isError: s.isError ?? false, text: (s.content?.[0]?.text ?? "").slice(0, 400), agent: sc(s).agentId ?? sc(s).id ?? sc(s).agent?.id }));
  const agentId = sc(s).agentId ?? sc(s).id ?? sc(s).agent?.id;
  if (!agentId) process.exit(2);
  const deadline = Date.now() + 12 * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    const w = await call("agent_poll", { agentIds: [agentId], timeoutMs: 25000 });
    const a = sc(w).agents?.[0] ?? sc(w);
    const line = JSON.stringify({ state: a.state, attempt: a.attempt, turn: a.turn, reason: a.statusReason, progress: (a.progress?.reasoning ?? a.progress ?? []).slice?.(-3) });
    if (line !== last) console.log("STATE", line);
    last = line;
    if (["completed", "partial", "blocked", "cancelled", "failed", "interrupted", "unknown"].includes(a.state)) {
      console.log("FINAL", JSON.stringify({ state: a.state, result: a.result ? { status: a.result.status, summary: a.result.summary, provenance: a.result.provenance, markdownBytes: (a.result.resultMarkdown ?? "").length } : null }));
      if (a.result?.resultMarkdown) console.log("RESULT_MARKDOWN_BEGIN\n" + a.result.resultMarkdown + "\nRESULT_MARKDOWN_END");
      break;
    }
  }
} else {
  console.log(JSON.stringify(sc(await call(mode, JSON.parse(process.argv[3] ?? "{}")))));
}
