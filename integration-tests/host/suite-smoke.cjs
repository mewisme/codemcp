"use strict";
/* global fetch */
// Clean-install smoke test: the extension comes from the INSTALLED release-candidate VSIX file (Production mode, so no
// test hooks exist), and no Rust toolchain is on PATH. It uses only public commands and the public MCP endpoint.
const { assert, vscode, sleep, record } = require("./common.cjs");
const fs = require("node:fs");
const path = require("node:path");

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp");
  assert.ok(ui, "the extension is installed from the VSIX file");
  assert.deepEqual(vscode.extensions.all.filter((e) => /^mewisme\./.test(e.id)).map((e) => e.id), ["mewisme.codemcp"], "exactly one CodeMCP extension");
  assert.ok(!ui.extensionPath.includes("extensionDevelopment"), "running the installed copy, not a development path");
  await ui.activate();
  const hooks = await vscode.commands.getCommands(true);
  assert.ok(!hooks.some((c) => c.startsWith("_codemcp.")), "no test hooks exist in a Production install");
  for (const c of ["codemcp.activateHere", "codemcp.diagnostics.copy", "codemcp.mcp.copyConnection", "codemcp.subagent.show", "codemcp.controlCenter.open"]) assert.ok(hooks.includes(c), `command ${c}`);
  // The Control Center opens as ONE editor tab from the installed package (also in a remote window, where the extension runs on the remote host).
  await vscode.commands.executeCommand("codemcp.controlCenter.open", "overview");
  await vscode.commands.executeCommand("codemcp.controlCenter.open", "diagnostics");
  const ccTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((tab) => tab.input instanceof vscode.TabInputWebview && /codemcp\.controlCenter$/.test(tab.input.viewType));
  for (let i = 0; i < 50 && ccTabs().length === 0; i++) await sleep(100);
  assert.equal(ccTabs().length, 1, "the Control Center is one reused editor tab");

  // A local run pins the state directory through the environment; in a remote host the helper cannot set it before the
  // extension starts its gateway, so ask the installed gateway where it keeps state (the one definition of that path).
  const stateDir = process.env.CODEMCP_STATE_DIR || require("node:child_process").execFileSync(path.join(ui.extensionPath, "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway"), ["--state-dir"], { encoding: "utf8" }).trim();
  const epFile = path.join(stateDir, "mcp-endpoint.json");
  // Off by default: a user turns it on (here through the public command, which also works in a remote window).
  assert.equal(vscode.workspace.getConfiguration("codemcp").get("localHttp.enabled"), false, "Local MCP HTTP is off by default");
  await vscode.commands.executeCommand("codemcp.localHttp.enable");
  for (let i = 0; i < 120 && !fs.existsSync(epFile); i++) await sleep(250);
  assert.ok(fs.existsSync(epFile), "the gateway published its local endpoint");
  const ep = JSON.parse(fs.readFileSync(epFile, "utf8"));
  const V = "2026-07-28";
  const call = async (method, params, name) => {
    const r = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + ep.token, "mcp-protocol-version": V, "mcp-method": method, ...(name ? { "mcp-name": name } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {} } } }) });
    return (await r.json()).result;
  };
  const noauth = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(noauth.status, 401, "the endpoint refuses unauthenticated callers");
  // The default is code mode: clients are shown search and execute only; every native tool goes through execute.
  const listTools = async () => (await call("tools/list", {})).tools.map((t) => t.name);
  assert.deepEqual((await listTools()).sort(), ["execute", "search"], "code mode is the default");
  // The calls below use native tools, so the user's setting selects direct mode (the extension pushes it to the gateway).
  await vscode.workspace.getConfiguration("codemcp").update("mcp.mode", "direct", vscode.ConfigurationTarget.Global);
  let tools = await listTools();
  for (let i = 0; i < 80 && !tools.includes("read_file"); i++) {
    await sleep(250);
    tools = await listTools();
  }
  for (const t of ["read_file", "edit_file", "run_command", "subagent_start", "browser_open", "memory_save", "learn", "skill_list"]) assert.ok(tools.includes(t), `tool ${t}`);
  const inactive = await call("tools/call", { name: "workspace_info", arguments: {} }, "workspace_info");
  assert.equal(inactive.structuredContent.error.code, "NotActive", "nothing is active until the user activates a window");

  // The user activates this window (a public command); the paired bridge, the workspace extension and its native module answer.
  await vscode.commands.executeCommand("codemcp.activateHere");
  let info;
  for (let i = 0; i < 80; i++) {
    info = await call("tools/call", { name: "workspace_info", arguments: {} }, "workspace_info");
    if (!info.isError) break;
    await sleep(250);
  }
  assert.equal(info.isError, false, JSON.stringify(info));
  assert.equal(info.structuredContent.native.state, "loaded", "the native module loads from the installed package");
  assert.equal(info.structuredContent.trusted, true);
  const read = await call("tools/call", { name: "read_file", arguments: { path: "a.txt" } }, "read_file");
  assert.equal(read.isError, false, JSON.stringify(read));
  const mem = await call("tools/call", { name: "memory_list", arguments: {} }, "memory_list");
  assert.equal(mem.isError, false, "native memory works in the installed package: " + JSON.stringify(mem));
  // an effectful tool needs approval; nobody answers the real modal in this suite, so we do not call one.
  record("smoke")({ gatewayPid: ep.pid, version: info.structuredContent.version ?? null });
};
