"use strict";
/* global fetch */
// Both companions loaded in one window (local). Real extension host, real Rust gateway, real NAPI module.
const { assert, vscode, waitForStatus, record } = require("./common.cjs");

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp-ui");
  assert.ok(ui, "UI companion is installed");
  await ui.activate();
  assert.ok(ui.isActive);

  const s = await waitForStatus((x) => x.companion.state !== "connecting" && x.link.state === "attached", 60000, "bridge + gateway link");
  assert.equal(s.companion.state, "connected", JSON.stringify(s.companion));
  assert.equal(s.companion.hello.native.state, "loaded", "native module loads in the real extension host");
  assert.equal(s.companion.hello.componentVersion, s.componentVersion, "components are version-synced");
  assert.equal(s.link.owner, true, "the only window owns the gateway");
  assert.equal(s.coordination.state, "none", "nothing is active until the user activates a window");

  assert.deepEqual(await vscode.commands.executeCommand("_codemcp.bridgeCall", "ping", { n: 1 }), { pong: true, echo: { n: 1 } });
  await assert.rejects(() => vscode.commands.executeCommand("_codemcp.bridgeCall", "nope"), /unknown method|UnknownMethod/i);

  // no active workspace: tool routing is refused, never guessed
  await assert.rejects(() => vscode.commands.executeCommand("_codemcp.workspaceInfo"), /no workspace is active|NotActive/i);

  // activation is explicit; then workspace_info is routed gateway -> UI -> workspace host and reports the real roots
  await vscode.commands.executeCommand("_codemcp.activate");
  const active = await waitForStatus((x) => x.coordination.role === "holder", 20000, "this window to become active");
  const info = await vscode.commands.executeCommand("_codemcp.workspaceInfo");
  assert.equal(info.tool, "workspace_info");
  assert.equal(info.generation, active.coordination.generation);
  assert.equal(info.roots.length, (vscode.workspace.workspaceFolders ?? []).length);
  // The UI host sees the folder as a vscode-remote:// URI, the workspace host as file://; the path is the same.
  assert.equal(vscode.Uri.parse(info.roots[0].uri).path.toLowerCase(), vscode.workspace.workspaceFolders[0].uri.path.toLowerCase()); // drive-letter case may differ
  if (vscode.env.remoteName) assert.equal(info.remoteName, vscode.env.remoteName.split("+")[0] === "wsl" ? "wsl" : info.remoteName);
  assert.equal(info.native.state, "loaded");

  // The same chain over the real HTTP MCP endpoint (gateway runs in this host only for local windows).
  if (!vscode.env.remoteName) {
    const fs = require("node:fs");
    const path = require("node:path");
    const ep = JSON.parse(fs.readFileSync(path.join(process.env.CODEMCP_STATE_DIR, "mcp-endpoint.json"), "utf8"));
    const V = "2026-07-28";
    const call = async (name, args) => {
      const r = await fetch(ep.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + ep.token, "mcp-protocol-version": V, "mcp-method": "tools/call", "mcp-name": name },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": V } } }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).result;
    };
    const disk = await call("read_file", { path: "a.txt" });
    assert.equal(disk.isError, false, JSON.stringify(disk));
    assert.equal(disk.structuredContent.source, "disk");
    const onDisk = disk.content[0].text;
    // unsaved edit in a real editor buffer is what the MCP client must see
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, "a.txt"));
    const ed = await vscode.window.showTextDocument(doc);
    await ed.edit((b) => b.insert(new vscode.Position(0, 0), "UNSAVED-MARKER\n"));
    assert.ok(doc.isDirty);
    const dirty = await call("read_file", { path: "a.txt" });
    assert.equal(dirty.structuredContent.source, "editorBuffer");
    assert.ok(dirty.content[0].text.startsWith("UNSAVED-MARKER"));
    assert.equal(dirty.structuredContent.dirty, true);
    assert.ok(!onDisk.includes("UNSAVED-MARKER"));
    const esc = await call("read_file", { path: "../outside.txt" });
    assert.equal(esc.isError, true);
    assert.equal(esc.structuredContent.error.code, "InvalidRequest");
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  }

  // deactivation fences the host immediately
  await vscode.commands.executeCommand("_codemcp.deactivate");
  await waitForStatus((x) => x.coordination.state === "none", 20000, "deactivation");
  await assert.rejects(() => vscode.commands.executeCommand("_codemcp.workspaceInfo"), /NotActive|no workspace is active/i);

  const cmds = await vscode.commands.getCommands(true);
  for (const c of ["codemcp.showStatus", "codemcp.activateHere", "codemcp.deactivate", "codemcp.pickWorkspace", "codemcp.restartGateway"]) assert.ok(cmds.includes(c), `${c} registered`);

  // restarting the owned gateway re-elects, reattaches and keeps the extension healthy
  const before = s.link.pid;
  await vscode.commands.executeCommand("codemcp.restartGateway");
  const after = await waitForStatus((x) => x.link.state === "attached" && x.link.pid !== before, 30000, "gateway restart");
  assert.equal(after.companion.state, "connected");
  // OpenAI tunnel against a local control-plane double: settings + SecretStorage + gateway + workspace host, in this editor.
  if (!vscode.env.remoteName) {
    const http = require("node:http");
    const KEY = "sk-host-suite-key-123456";
    const plane = { cmds: [], posts: [], auth: new Set() };
    const server = http.createServer((req, res) => {
      plane.auth.add(req.headers.authorization);
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url.includes("/poll")) {
          const c = plane.cmds.shift();
          if (!c) return setTimeout(() => { res.statusCode = 204; res.end(); }, 50);
          res.setHeader("content-type", "application/json");
          return res.end(JSON.stringify({ commands: [c] }));
        }
        if (req.method === "POST") plane.posts.push({ body: JSON.parse(Buffer.concat(chunks).toString()), shard: req.headers["x-tunnel-shard-token"] });
        res.setHeader("content-type", "application/json");
        res.end(req.method === "POST" ? '{"status":"ok"}' : '{"id":"tun_host","name":"n","description":"d"}');
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    process.env.CODEMCP_OPENAI_BASE_URL = "http://127.0.0.1:" + server.address().port;
    try {
      const before2 = (await waitForStatus((x) => x.link.state === "attached", 30000, "gateway")).link.pid;
      await vscode.commands.executeCommand("codemcp.restartGateway"); // the new gateway inherits the control-plane URL
      await waitForStatus((x) => x.link.state === "attached" && x.link.pid !== before2, 30000, "gateway restart #2");
      await vscode.commands.executeCommand("_codemcp.activate");
      await waitForStatus((x) => x.coordination.role === "holder", 20000, "re-activation");
      const cfgw = vscode.workspace.getConfiguration("codemcp");
      await cfgw.update("openai.tunnelId", "tun_host", vscode.ConfigurationTarget.Global);
      await cfgw.update("openai.enabled", true, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand("_codemcp.openaiSetKey", KEY);
      const up = await waitForStatus((x) => x.openai && x.openai.state === "connected", 30000, "tunnel connected").catch(async () => { throw new Error("tunnel never connected; openai=" + JSON.stringify((await vscode.commands.executeCommand("_codemcp.getStatus")).openai) + "; plane=" + JSON.stringify([...plane.auth])); });
      assert.equal(up.openai.hasCredential, true);
      assert.ok(!JSON.stringify(up).includes(KEY), "status never carries the key");
      plane.cmds.push({ request_id: "host-1", shard_token: "shard-host-1", command_type: "jsonrpc", channel: "main", headers: {}, jsonrpc: { jsonrpc: "2.0", id: "r1", method: "tools/call", params: { name: "workspace_info", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } } });
      const t0 = Date.now();
      while (!plane.posts.find((p) => p.body.request_id === "host-1")) {
        if (Date.now() - t0 > 20000) throw new Error("tunnel call was never answered");
        await new Promise((r) => setTimeout(r, 50));
      }
      const posted = plane.posts.find((p) => p.body.request_id === "host-1");
      assert.equal(posted.shard, "shard-host-1");
      assert.equal(posted.body.resp_json.result.isError, false, JSON.stringify(posted.body));
      assert.equal(posted.body.resp_json.result.structuredContent.tool, "workspace_info");
      assert.equal(posted.body.resp_json.result.structuredContent.roots.length, (vscode.workspace.workspaceFolders ?? []).length);
      assert.deepEqual([...plane.auth], ["Bearer " + KEY]);
      // removing the key stops the tunnel
      await vscode.commands.executeCommand("codemcp.openai.removeCredential");
      await waitForStatus((x) => x.openai && x.openai.state === undefined && x.openai.hasCredential === false, 20000, "tunnel removed");
    } finally {
      await vscode.workspace.getConfiguration("codemcp").update("openai.enabled", false, vscode.ConfigurationTarget.Global);
      await new Promise((r) => server.close(r));
    }
  }
  // Real Quick Tunnel through Cloudflare's edge, driven through the extension (opt-in: needs network and cloudflared).
  if (!vscode.env.remoteName && process.env.CODEMCP_REAL_CLOUDFLARED) {
    const q = await vscode.commands.executeCommand("_codemcp.cloudflareQuick", process.env.CODEMCP_REAL_CLOUDFLARED);
    assert.ok(q.token && q.token.length >= 32);
    const st = await waitForStatus((x) => x.cloudflare && x.cloudflare.quick.state === "running" && x.cloudflare.quick.url, 90000, "quick tunnel URL");
    assert.ok(!JSON.stringify(st).includes(q.token), "status never carries the quick token");
    const url = st.cloudflare.quick.url;
    let body;
    for (let i = 0; i < 60 && !body; i++) {
      const r = await fetch(url + "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + q.token, "mcp-method": "tools/call", "mcp-name": "workspace_info", "mcp-protocol-version": "2026-07-28" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_info", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }) }).catch(() => undefined);
      if (r && r.status === 200) body = await r.json();
      else await new Promise((res) => setTimeout(res, 1000));
    }
    assert.ok(body, "no answer through the real Quick Tunnel");
    assert.equal(body.result.isError, false, JSON.stringify(body));
    assert.equal(body.result.structuredContent.tool, "workspace_info");
    const denied = await fetch(url + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 401);
    await vscode.commands.executeCommand("codemcp.cloudflare.stopQuick");
    await waitForStatus((x) => x.cloudflare && !x.cloudflare.quick.configured, 20000, "quick tunnel stopped");
  }
  record("both")({ gatewayPid: after.link.pid, remoteName: s.companion.hello.remoteName, platform: s.companion.hello.platform });
};
