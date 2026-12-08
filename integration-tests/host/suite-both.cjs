"use strict";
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
  record("both")({ gatewayPid: after.link.pid, remoteName: s.companion.hello.remoteName, platform: s.companion.hello.platform });
};
