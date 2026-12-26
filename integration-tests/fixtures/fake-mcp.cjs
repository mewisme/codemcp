"use strict";
// A minimal stdio MCP server (revision 2026-07-28) with one read-only tool, for the capabilities host suite.
const VERSION = "2026-07-28";
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const complete = (result) => ({ resultType: "complete", ttlMs: 0, cacheScope: "private", ...result });

function answer(method, params) {
  switch (method) {
    case "server/discover": return complete({ supportedVersions: [VERSION], capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} } });
    case "tools/list": return complete({ tools: [{ name: "echo", description: "Returns its text", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } }] });
    case "tools/call": return complete({ content: [{ type: "text", text: String(params?.arguments?.text ?? "") }] });
    case "resources/list": return complete({ resources: [] });
    case "resources/templates/list": return complete({ resourceTemplates: [] });
    case "prompts/list": return complete({ prompts: [] });
    default: return undefined;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const { id, method, params } = message;
    if (id === undefined || id === null || typeof method !== "string") continue;
    if (method === "subscriptions/listen") {
      send({ method: "notifications/subscriptions/acknowledged", params: { notifications: params?.notifications ?? {}, _meta: { "io.modelcontextprotocol/subscriptionId": id } } });
      continue;
    }
    const result = answer(method, params);
    send(result ? { id, result } : { id, error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
