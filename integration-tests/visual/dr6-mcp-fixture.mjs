// MCP server fixture for the DR6 capabilities pass (revision 2026-07-28): stdio by default, Streamable HTTP with
// `--http` (loopback, port chosen by the system, printed as one JSON line). `--tools N` offers N read-only echo tools,
// paged by 40 so the gateway's cursor handling runs too.
// usage: node dr6-mcp-fixture.mjs [--tools 120] [--http]
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const VERSION = "2026-07-28";
const complete = (result) => ({ resultType: "complete", ttlMs: 0, cacheScope: "private", ...result });

export function answerer(count) {
  const tools = Array.from({ length: count }, (_, i) => ({ name: `tool_${String(i).padStart(3, "0")}`, description: `Fixture tool ${i}`, inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } }));
  return (method, params) => {
    switch (method) {
      case "server/discover": return complete({ supportedVersions: [VERSION], capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} } });
      case "tools/list": {
        const from = Number(params?.cursor ?? 0);
        return complete({ tools: tools.slice(from, from + 40), ...(from + 40 < tools.length ? { nextCursor: String(from + 40) } : {}) });
      }
      case "tools/call": return complete({ content: [{ type: "text", text: String(params?.arguments?.text ?? "") }] });
      case "resources/list": return complete({ resources: [] });
      case "resources/templates/list": return complete({ resourceTemplates: [] });
      case "prompts/list": return complete({ prompts: [] });
      default: return undefined;
    }
  };
}

const reply = (answer, { id, method, params }) => {
  if (id === undefined || id === null || typeof method !== "string") return undefined;
  const result = answer(method, params);
  return { jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) };
};

/** The HTTP fixture inside the calling process: `{ url, requests(), close() }`. */
export async function startHttp(count = 3) {
  const answer = answerer(count);
  let seen = 0;
  const server = createServer((req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let message;
      try { message = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      seen++;
      const out = reply(answer, message);
      if (!out) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise((ok, fail) => { server.listen(0, "127.0.0.1", ok); server.on("error", fail); });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, requests: () => seen, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--tools");
  const count = at > 0 ? Number(process.argv[at + 1]) : 3;
  if (process.argv.includes("--http")) {
    console.log(JSON.stringify({ url: (await startHttp(count)).url }));
  } else {
    const answer = answerer(count);
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const out = reply(answer, message);
        if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
      }
    });
    process.stdin.on("end", () => process.exit(0));
  }
}
