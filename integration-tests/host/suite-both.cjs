"use strict";
// Both companions loaded in one window (local). Real extension host, real Rust gateway, real NAPI module.
const { assert, vscode, waitForStatus, record } = require("./common.cjs");

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp-ui");
  assert.ok(ui, "UI companion is installed");
  await ui.activate();
  assert.ok(ui.isActive);

  const s = await waitForStatus((x) => x.companion.state !== "connecting" && x.gateway.state !== "starting", 60000, "bridge + gateway to settle");
  assert.equal(s.companion.state, "connected", JSON.stringify(s.companion));
  assert.equal(s.companion.hello.native.state, "loaded", "native module loads in the real extension host");
  assert.equal(s.companion.hello.componentVersion, s.componentVersion, "components are version-synced");
  assert.equal(s.gateway.state, "ready");

  // UI -> workspace through the real command bridge (identity echo + version checked inside)
  assert.deepEqual(await vscode.commands.executeCommand("_codemcp.bridgeCall", "ping", { n: 1 }), { pong: true, echo: { n: 1 } });
  const ws = await vscode.commands.executeCommand("_codemcp.bridgeCall", "status");
  assert.equal(ws.component, "workspace");
  assert.equal(ws.workspaceFolders, (vscode.workspace.workspaceFolders ?? []).length);
  assert.equal(ws.trusted, vscode.workspace.isTrusted);

  // UI -> gateway (Rust child) through the shared envelope
  const gw = await vscode.commands.executeCommand("_codemcp.gatewayCall", "status");
  assert.equal(gw.component, "gateway");
  assert.equal(gw.pid, s.gateway.pid);

  // typed failures survive the command boundary
  await assert.rejects(() => vscode.commands.executeCommand("_codemcp.bridgeCall", "nope"), /unknown method|UnknownMethod/i);

  // the real UI contributions exist
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ["codemcp.showStatus", "codemcp.restartGateway"]) assert.ok(cmds.includes(c), `${c} registered`);

  // gateway restart keeps the extension healthy and yields a new pid
  await vscode.commands.executeCommand("codemcp.restartGateway");
  const after = await waitForStatus((x) => x.gateway.state === "ready" && x.gateway.pid !== s.gateway.pid, 20000, "gateway restart");
  assert.equal(after.companion.state, "connected");
  record("both")({ gatewayPid: after.gateway.pid, remoteName: s.companion.hello.remoteName, platform: s.companion.hello.platform });
};
