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
