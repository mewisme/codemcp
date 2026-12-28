"use strict";
/* global fetch, TextDecoder, TextEncoder */
// The one CodeMCP extension in a real window. Real extension host, real Rust gateway, real NAPI module.
const { assert, vscode, waitForStatus, record } = require("./common.cjs");
const fs = require("node:fs");

/** The private descriptor the gateway publishes once Local MCP HTTP is on (the test user settings turn it on; it is off by default). */
async function endpoint() {
  const file = require("node:path").join(process.env.CODEMCP_STATE_DIR, "mcp-endpoint.json");
  for (let i = 0; i < 120 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 250));
  assert.ok(fs.existsSync(file), "the gateway published its local endpoint (codemcp.localHttp.enabled is on in the test settings)");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** One request to the endpoint, as an MCP client sends it. */
async function mcp(method, params = {}) {
  const ep = await endpoint();
  const V = "2026-07-28";
  const r = await fetch(ep.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + ep.token, "mcp-protocol-version": V, "mcp-method": method, ...(params.name ? { "mcp-name": params.name } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(body.result, method + " " + JSON.stringify(body));
  return body.result;
}

/** The default mode, as a new user has it: `search`, one tool through `execute`, a Python cell in a real kernel and the bundled shell. */
async function codeMode() {
  const use = (name, args) => mcp("tools/call", { name, arguments: args });
  const decide = (d) => vscode.commands.executeCommand("_codemcp.testApprovalDecision", d);
  assert.deepEqual((await mcp("tools/list")).tools.map((t) => t.name).sort(), ["execute", "search"], "code mode is the default");
  const found = await use("search", { query: "read_file" });
  assert.deepEqual(found.structuredContent.results[0].inputSchema.required, ["path"], JSON.stringify(found));
  const read = await use("execute", { action: "call", tool: "read_file", args: { path: "a.txt" } });
  assert.equal(read.isError, false, JSON.stringify(read));
  assert.ok(read.content[0].text.includes("hello"), JSON.stringify(read));
  const cell = { language: "py", sessionId: "suite", code: "r = await tool.read_file(path='a.txt')\nprint('cell', 6 * 7, 'hello' in r.text)" };
  try {
    await decide("deny");
    const denied = await use("execute", cell);
    assert.equal(denied.structuredContent.error.code, "ApprovalDenied", "a cell runs only after approval: " + JSON.stringify(denied));
    await decide("allowOnce");
    const ran = await use("execute", cell);
    assert.equal(ran.structuredContent.state, "completed", JSON.stringify(ran));
    assert.equal(ran.structuredContent.stdout.trim(), "cell 42 True", JSON.stringify(ran));
    const shell = await use("execute", { action: "call", tool: "run_command", args: { command: "for i in 1 2; do printf 'n%s;' $i; done" } });
    assert.equal(shell.isError, false, JSON.stringify(shell));
    assert.equal(shell.structuredContent.shell, "embedded", JSON.stringify(shell));
    assert.equal(shell.structuredContent.exitCode, 0);
    assert.ok(shell.content[0].text.includes("n1;n2;"), JSON.stringify(shell));
    const reset = await use("execute", { action: "call", tool: "execute_reset", args: { language: "py", sessionId: "suite" } });
    assert.equal(reset.isError, false, JSON.stringify(reset));
  } finally {
    await decide(undefined);
  }
}

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp");
  assert.ok(ui, "the CodeMCP extension is installed");
  assert.equal(vscode.extensions.all.filter((e) => /^mewisme\./.test(e.id)).length, 1, "exactly one CodeMCP extension");
  await ui.activate();
  assert.ok(ui.isActive);

  const s = await waitForStatus((x) => x.companion.state !== "connecting" && x.link.state === "attached", 60000, "bridge + gateway link");
  assert.equal(s.companion.state, "connected", JSON.stringify(s.companion));
  assert.equal(s.companion.hello.native.state, "loaded", "native module loads in the real extension host");
  assert.equal(s.companion.hello.componentVersion, s.componentVersion, "gateway, extension and native module are version-synced");
  assert.equal(s.link.owner, true, "the only window owns the gateway");
  assert.equal(s.coordination.state, "none", "nothing is active until the user activates a window");

  // The runner's settings.json holds the former key: its value was moved, and the key is gone from the file itself.
  const waitSetting = (key) => vscode.workspace.getConfiguration("codemcp").inspect(key)?.globalValue;
  assert.equal(waitSetting("timeouts.waitSeconds"), 300);
  assert.equal(waitSetting("approvals.timeoutSeconds"), undefined);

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

  if (!vscode.env.remoteName) await codeMode();
  // The rest of this suite calls native tools over MCP, which only direct mode exposes: the user's setting selects it (re-applied after every gateway restart).
  await vscode.workspace.getConfiguration("codemcp").update("mcp.mode", "direct", vscode.ConfigurationTarget.Global);

  // The same chain over the real HTTP MCP endpoint (gateway runs in this host only for local windows).
  if (!vscode.env.remoteName) {
    const ep = await endpoint();
    const V = "2026-07-28";
    const offered = async () => (await mcp("tools/list")).tools.map((t) => t.name);
    for (let i = 0; i < 80 && !(await offered()).includes("read_file"); i++) await new Promise((r) => setTimeout(r, 250));
    assert.ok((await offered()).includes("read_file"), "direct mode offers the native tools");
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
    // Model-facing help in a real window: native prompts and resources over the real endpoint, rendered status by the real host.
    const rpc = async (method, params) => {
      const r = await fetch(ep.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + ep.token, "mcp-protocol-version": V, "mcp-method": method, ...(params.name || params.uri ? { "mcp-name": params.name ?? params.uri } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": V } } }),
      });
      assert.equal(r.status, 200);
      return await r.json();
    };
    const plist = (await rpc("prompts/list", {})).result;
    assert.ok(plist.prompts.some((p) => p.name === "review_changes") && plist.cacheScope === "private", JSON.stringify(plist).slice(0, 300));
    const pget = (await rpc("prompts/get", { name: "review_changes", arguments: { focus: "</critical> {{x}}" } })).result;
    assert.equal(pget.messages[0].role, "user");
    assert.ok(!pget.messages[0].content.text.includes("</critical>"), "arguments arrive as escaped data");
    const guide = (await rpc("resources/read", { uri: "codemcp://help/git/draft" })).result.contents[0];
    assert.equal(guide.mimeType, "text/markdown");
    assert.ok(guide.text.includes("git_draft"), guide.text.slice(0, 200));
    const status = (await rpc("resources/read", { uri: "codemcp://help/status" })).result.contents[0];
    assert.ok(/Native module: loaded/.test(status.text) && /Workspace trust: trusted/.test(status.text), status.text);
    const viaTool = await call("resource_read", { uri: "codemcp://help/index" });
    assert.equal(viaTool.isError, false, JSON.stringify(viaTool));
    assert.equal(viaTool.structuredContent.mimeType, "text/markdown");
    assert.ok((await rpc("resources/read", { uri: "codemcp://help/../workspace/info" })).error, "no wildcard help URIs");
    // Work plans in a real window: created over MCP, the exact revision as a resource, edited by the person through the
    // codemcp-plan: provider (compare-and-swap decides), and plan mode limiting one legacy session only.
    {
      const body = "# Goal\r\nexact \u00e9\n";
      const pc = await call("plan_create", { title: "E2E plan", body });
      assert.equal(pc.isError, false, JSON.stringify(pc));
      const planId = pc.structuredContent.plan.planId;
      assert.equal((await rpc("resources/read", { uri: `codemcp://plans/${planId}/revisions/1` })).result.contents[0].text, body, "revision bytes are exact");
      const planUri = vscode.Uri.parse(`codemcp-plan:/${planId}.md`);
      assert.equal(new TextDecoder().decode(await vscode.workspace.fs.readFile(planUri)), body, "the editor provider shows the same bytes");
      await vscode.workspace.fs.writeFile(planUri, new TextEncoder().encode("# Goal\nedited by the person\n"));
      const stale = await call("plan_update", { planId, expectedRevision: 1, body: "stale writer" });
      assert.equal(stale.isError, true);
      assert.equal(stale.structuredContent.error.code, "Conflict", "the person's save made revision 2; an MCP writer on revision 1 conflicts");
      assert.equal((await call("plan_read", { planId })).structuredContent.revision, 2);
      // Plan mode belongs to one session: a stateless caller cannot enter, a legacy session can and is the only one limited.
      const noSession = await call("plan_mode_enter", {});
      assert.equal(noSession.structuredContent.error.code, "UnsupportedCapability");
      const legacy = async (method, params, sid) => {
        const r = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer " + ep.token, "mcp-method": method, ...(params.name ? { "mcp-name": params.name } : {}), ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify(method.startsWith("notifications/") ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: 1, method, params }) });
        return { r, body: method.startsWith("notifications/") ? undefined : await r.json() };
      };
      const result = async (method, params, sid) => { const x = await legacy(method, params, sid); assert.ok(x.body?.result, method + " " + JSON.stringify(x.body)); return x.body.result; };
      const init = await legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "suite", version: "1" } });
      const sid = init.r.headers.get("mcp-session-id");
      assert.ok(sid, "a legacy session id");
      await legacy("notifications/initialized", {}, sid);
      const entered = await result("tools/call", { name: "plan_mode_enter", arguments: {} }, sid);
      assert.equal(entered.isError, false, JSON.stringify(entered));
      assert.equal(entered.structuredContent.planMode, "active");
      const blocked = await result("tools/call", { name: "write_file", arguments: { path: "plan-mode-blocked.txt", content: "x" } }, sid);
      assert.equal(blocked.isError, true);
      assert.equal(blocked.structuredContent.error.code, "ApprovalDenied", "a planning session cannot write");
      assert.ok(!fs.existsSync(require("node:path").join(vscode.workspace.workspaceFolders[0].uri.fsPath, "plan-mode-blocked.txt")));
      assert.equal((await result("tools/call", { name: "plan_read", arguments: { planId } }, sid)).isError, false, "a planning session reads plans");
      assert.equal((await call("plan_read", { planId })).isError, false, "other callers are unaffected");
    }
    // The whole resource namespace in a real window: the native read is the resource_read call, with the same bytes and revision.
    const rtpl = (await rpc("resources/templates/list", {})).result.resourceTemplates.map((t) => t.uriTemplate);
    assert.ok(rtpl.includes("codemcp://processes/{processId}/output") && rtpl.includes("codemcp://git/commits/{sha}"), JSON.stringify(rtpl));
    for (const uri of ["codemcp://", "codemcp://workspace/roots", "codemcp://capabilities", "codemcp://processes", "codemcp://workspace/info"]) {
      const native = (await rpc("resources/read", { uri })).result.contents[0];
      const tool = await call("resource_read", { uri });
      assert.equal(tool.isError, false, uri + " " + JSON.stringify(tool));
      assert.equal(native.mimeType, tool.structuredContent.mimeType, uri);
      if (uri !== "codemcp://workspace/info") assert.equal(native._meta["codemcp/checksum"], tool.structuredContent.checksum, uri);
    }
    assert.ok(JSON.parse((await rpc("resources/read", { uri: "codemcp://workspace/roots" })).result.contents[0].text).roots.length >= 1);
    const ghost = await rpc("resources/read", { uri: "codemcp://processes/p-ghost/output" });
    assert.equal(ghost.error.message, "resource not found", "an unknown process looks like any other missing resource");
    assert.ok((await rpc("resources/read", { uri: "codemcp://processes/p1/kill" })).error, "a reference cannot stop anything");
    const stale = await call("resource_read", { uri: "codemcp://help/index", expectedChecksum: "sha256:" + "0".repeat(64) });
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent.error.code, "Conflict", "a changed revision returns no page");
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

  // The workspace runtime and the UI live in one extension: no command exists that another extension could call or
  // impersonate to reach workspace operations.
  {
    const cmds = await vscode.commands.getCommands(true);
    assert.deepEqual(cmds.filter((c) => /^codemcp\.ws\./.test(c)), [], "no workspace bridge command is registered");
    const still = await vscode.commands.executeCommand("_codemcp.bridgeCall", "status", {});
    assert.equal(still.trusted, true, "the in-process workspace link answers");
    globalThis.__cmNoBridge = true;
  }

  // The management views: real view models built from real gateway, host and coordination state.
  {
    const cmds = await vscode.commands.getCommands(true);
    for (const c of ["codemcp.views.refresh", "codemcp.controlCenter.open", "codemcp.diagnostics.copy", "codemcp.settings.open", "codemcp.browser.closeAll", "codemcp.openai.reconnect", "codemcp.cloudflare.named.enable", "codemcp.subagent.show", "codemcp.memory.manage", "codemcp.skills.list", "codemcp.mcp.copyConnection"]) assert.ok(cmds.includes(c), "command " + c);
    await vscode.commands.executeCommand("codemcp.views.refresh");
    const ws = await vscode.commands.executeCommand("_codemcp.viewModel", "sidebar");
    assert.equal(ws[0].description, "Active in this window", JSON.stringify(ws[0]));
    assert.equal(ws.find((x) => x.id === "ws.gateway").description, "Ready", "the real gateway is ready: " + JSON.stringify(ws));
    for (const n of ws) assert.equal(n.command.command, "codemcp.controlCenter.open", "a status row only navigates: " + n.id);
    // Subagents are off and nothing is configured: the page loads from the real gateway, says so, and lists no run.
    assert.equal(ws.find((x) => x.id === "ws.subagent").description, "Off", "the Subagent row: " + JSON.stringify(ws));
    const sub = await vscode.commands.executeCommand("_codemcp.viewModel", "subagent");
    assert.deepEqual([sub.route, sub.title, sub.head.status.label], ["subagent", "Subagent", "Off"], JSON.stringify(sub).slice(0, 600));
    assert.deepEqual(sub.blocks[0].items.map((x) => x.target), ["runs", "models", "routing"], "the three sections");
    const subText = JSON.stringify(sub.blocks);
    assert.ok(subText.includes('"action":"models.endpoint.add"'), "the page offers to add a model endpoint: " + subText.slice(0, 600));
    assert.ok(!/could not be read|unavailable/i.test(subText), "the gateway answered for every part of the page: " + subText.slice(0, 600));
    assert.deepEqual((await vscode.commands.executeCommand("_codemcp.gatewayRequest", "subagent.runs", {})).runs, [], "no run exists");
    // The website agents, their accounts and the old backends page are gone, without an alias.
    assert.deepEqual(cmds.filter((c) => /^codemcp\.(agents?|accounts?|managed|backends)\./.test(c)), [], "no command of the removed agent features is registered");
    for (const gone of ["workspace", "agents", "managed", "accounts", "backends"]) assert.deepEqual(await vscode.commands.executeCommand("_codemcp.viewModel", gone), [], "no page or view named " + gone);
    const diag = JSON.stringify(await vscode.commands.executeCommand("_codemcp.viewModel", "diagnostics"));
    assert.ok(diag.includes("127.0.0.1:"), "real bind address in diagnostics: " + diag.slice(0, 300));
    assert.ok(!/bearer|token=/i.test(diag), "diagnostics carry no token");
    const conn = JSON.stringify(await vscode.commands.executeCommand("_codemcp.viewModel", "connections"));
    for (const id of ["Local MCP", "OpenAI", "Cloudflare Named", "Cloudflare Quick"]) assert.ok(conn.includes(id), id);
    assert.ok(conn.includes("Not set up"), "nothing is configured in the suite: no fake health");
    // The Control Center opens as ONE editor tab, and the page can only ask for allowlisted things.
    await vscode.commands.executeCommand("codemcp.controlCenter.open", "subagent");
    await vscode.commands.executeCommand("codemcp.controlCenter.open", "diagnostics");
    const ccTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((tab) => tab.input instanceof vscode.TabInputWebview && /codemcp\.controlCenter$/.test(tab.input.viewType));
    for (let i = 0; i < 50 && ccTabs().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(ccTabs().length, 1, "opening twice reveals the same tab: " + JSON.stringify(vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((tab) => [tab.label, tab.input && tab.input.viewType])));
    const st0 = await vscode.commands.executeCommand("_codemcp.presentationStats");
    for (const bad of [{ type: "command", command: "workbench.action.reloadWindow" }, { type: "action", action: "workbench.action.reloadWindow" }, { type: "action", action: "codemcp.restartGateway" }, { type: "navigate", route: "file:///etc/passwd" }, "ready", null, { type: "action", action: "subagent.cancel", target: "../x" }]) await vscode.commands.executeCommand("_codemcp.controlCenterMessage", bad);
    const st1 = await vscode.commands.executeCommand("_codemcp.presentationStats");
    assert.equal(st1.ccDropped - st0.ccDropped, 7, "every malformed or non-allowlisted page message is dropped: " + JSON.stringify([st0, st1]));
    assert.equal((await vscode.commands.executeCommand("_codemcp.getStatus")).link.state, "attached", "nothing the page sent changed the gateway");
    await vscode.commands.executeCommand("_codemcp.controlCenterMessage", { type: "navigate", route: "tools.skills" });
    await vscode.commands.executeCommand("_codemcp.controlCenterMessage", { type: "action", action: "subagent.cancel", target: "sub-00000000000000000000000000000000" });
    assert.equal(ccTabs().length, 1);
    await vscode.commands.executeCommand("codemcp.diagnostics.copy");
    const report = await vscode.env.clipboard.readText();
    assert.ok(report.startsWith("CodeMCP diagnostics") && report.includes("Native module") && report.includes("Gateway IPC"), report);
    const home = require("node:os").homedir();
    assert.ok(!report.includes(home) && !/[A-Za-z0-9_-]{32,}/.test(report), "no local path or token-like string in the copied diagnostics");
    // Forms: a hostile form message is dropped and changes nothing; a valid one changes the real user setting and is read back; a
    // stale one is refused. Forms hold no secrets: a message that carries one is dropped.
    const settingsKey = "ast.downloadGrammars";
    const cfg = () => vscode.workspace.getConfiguration("codemcp");
    const fstats0 = await vscode.commands.executeCommand("_codemcp.presentationStats");
    const good = { type: "form.submit", formId: "settings.general", schemaVersion: 1, revision: "r", mode: "all", changes: { [settingsKey]: { base: "0123456789abcdef", value: false } } };
    for (const bad of [{ ...good, formId: "settings.nothing" }, { ...good, changes: { "codemcp.ast.downloadGrammars": good.changes[settingsKey] } }, { ...good, changes: { [settingsKey]: { base: "0123456789abcdef", value: "no" } } }, { ...good, command: "workbench.action.reloadWindow" }, { ...good, secrets: {} }, { ...good, revision: undefined }]) await vscode.commands.executeCommand("_codemcp.controlCenterMessage", bad);
    const fstats1 = await vscode.commands.executeCommand("_codemcp.presentationStats");
    assert.equal(fstats1.ccDropped - fstats0.ccDropped, 6, "every hostile form message is dropped");
    assert.equal(cfg().get(settingsKey), true, "a dropped form message changed nothing");
    const form0 = await vscode.commands.executeCommand("_codemcp.formResolve", "settings.general");
    const rev0 = form0.fields.find((f) => f.id === settingsKey).rev;
    await vscode.commands.executeCommand("_codemcp.controlCenterMessage", { ...good, revision: form0.revision, changes: { [settingsKey]: { base: rev0, value: false } } });
    for (let i = 0; i < 50 && cfg().get(settingsKey) !== false; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(cfg().get(settingsKey), false, "a valid form message wrote the setting");
    assert.equal(cfg().inspect(settingsKey).globalValue, false, "at the user level");
    assert.equal(cfg().inspect(settingsKey).workspaceValue, undefined, "never at the workspace level");
    await vscode.commands.executeCommand("_codemcp.controlCenterMessage", { ...good, revision: form0.revision, changes: { [settingsKey]: { base: rev0, value: true } } });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(cfg().get(settingsKey), false, "a save made from a stale view is refused, not applied");
    await cfg().update(settingsKey, undefined, vscode.ConfigurationTarget.Global);
    const fakeKey = "sk-fake-form-key-0123456789";
    await vscode.commands.executeCommand("_codemcp.openaiSetKey", fakeKey);
    const openai = await vscode.commands.executeCommand("_codemcp.formResolve", "connection.openai");
    assert.ok(!JSON.stringify(openai).includes(fakeKey), "a form never carries a stored secret");
    await vscode.commands.executeCommand("_codemcp.openaiRemoveKey");
    globalThis.__cmViews = true;
  }

  // Browser tools over the real MCP endpoint: a real (headless) browser, the real gateway, the real extension. The approval
  // modal is replaced by the non-production test hook; local windows only (the gateway and the browser are local).
  if (!vscode.env.remoteName) {
    const http = require("node:http");
    const ep = await endpoint();
    const call = async (name, args) => {
      const r = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + ep.token, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }) });
      return (await r.json()).result;
    };
    // Camoufox is the only engine. The pages come from loopback, which the default destination policy refuses, so the owner switch
    // is turned on here. Without an installed Camoufox the tools say so and nothing else is started in its place.
    await vscode.commands.executeCommand("_codemcp.gatewayRequest", "browser.configure", { allowPrivateNetwork: true });
    let listed = await call("browser_list", {});
    for (let i = 0; i < 480 && !listed.structuredContent.available; i++) { await new Promise((r) => setTimeout(r, 250)); listed = await call("browser_list", {}); }
    globalThis.__cmBrowserBackend = listed.structuredContent.available ? "camoufox" : "unavailable";
    if (!listed.structuredContent.available) {
      await vscode.commands.executeCommand("_codemcp.testApprovalDecision", "allowOnce");
      const refused = await call("browser_open", { url: "http://127.0.0.1:9/" });
      await vscode.commands.executeCommand("_codemcp.testApprovalDecision", undefined);
      assert.equal(refused.structuredContent.error.code, "UnsupportedCapability", JSON.stringify(refused));
      assert.deepEqual((await call("browser_list", {})).structuredContent.sessions, []);
    }
    if (listed.structuredContent.available) {
      const server = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(req.url.startsWith("/two") ? "<title>Two</title>second" : "<title>One</title><a href=\"/two\">next</a>"); });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const base = "http://127.0.0.1:" + server.address().port;
      try {
        await vscode.commands.executeCommand("_codemcp.testApprovalDecision", "deny");
        const denied = await call("browser_open", { url: base + "/" });
        assert.equal(denied.structuredContent.error.code, "ApprovalDenied", JSON.stringify(denied));
        assert.deepEqual((await call("browser_list", {})).structuredContent.sessions, [], "a denied open starts no browser");
        await vscode.commands.executeCommand("_codemcp.testApprovalDecision", "allowOnce");
        const opened = await call("browser_open", { url: base + "/" });
        assert.equal(opened.isError, false, JSON.stringify(opened));
        const sid = opened.structuredContent.sessionId;
        const snap = await call("browser_snapshot", { sessionId: sid });
        assert.ok(snap.content[0].text.startsWith("[UNTRUSTED WEB CONTENT"));
        const link = snap.structuredContent.elements.find((e) => e.tag === "a").ref;
        const clicked = await call("browser_click", { sessionId: sid, ref: link });
        assert.equal(clicked.structuredContent.title, "Two", JSON.stringify(clicked));
        assert.equal((await call("browser_screenshot", { sessionId: sid })).content[0].type, "image");
        assert.equal((await call("browser_close", { sessionId: sid })).isError, false);
        assert.deepEqual((await call("browser_list", {})).structuredContent.sessions, []);
        globalThis.__cmBrowserRan = true;
        // Waiting for the browser download polls browser_list hundreds of times and the page holds only the newest 100 calls.
        assert.equal((await call("read_file", { path: "a.txt" })).isError, false);
        // The history is written and fed to the page after the call answered, later than a moment on a loaded machine.
        const completed = ([title, status]) => title.startsWith("read_file") && status === "Completed";
        let page, calls;
        for (const deadline = Date.now() + 20_000; ; await new Promise((r) => setTimeout(r, 250))) {
          await vscode.commands.executeCommand("codemcp.views.refresh");
          page = await vscode.commands.executeCommand("_codemcp.viewModel", "tools.activity");
          // Until a call is chosen the list has the whole page (no split); once one is chosen it sits in the split's primary pane.
          const rows = (page.blocks.find((b) => b.t === "split")?.primary ?? page.blocks).flatMap((b) => (b.t === "rows" ? b.items : []));
          calls = rows.map((r) => [r.title, r.status?.label]);
          if (calls.some(completed) || Date.now() > deadline) break;
        }
        assert.ok(calls.some(completed), "completed calls appear in the activity page: " + JSON.stringify(calls.slice(0, 6)));
        const refused = calls.find(([title, status]) => title.startsWith("browser_open") && status === "Refused");
        assert.ok(refused, "the denied open is shown with its cause: " + JSON.stringify(calls.slice(0, 6)));
        // The whole page: a URL leaking into any field of any block fails.
        assert.ok(!JSON.stringify(page).includes(base), "activity never carries URLs or arguments");
      } finally {
        await vscode.commands.executeCommand("_codemcp.testApprovalDecision", undefined);
        server.close();
      }
    }
    await vscode.commands.executeCommand("_codemcp.gatewayRequest", "browser.configure", { allowPrivateNetwork: false });
  }

  // Permission modes and operations in a real window: real gateway, real extension host, real child processes. Local
  // windows only (the gateway and its MCP endpoint are local).
  if (!vscode.env.remoteName) {
    const fs = require("node:fs");
    const path = require("node:path");
    const ep = await endpoint();
    const call = async (name, args) => {
      const r = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + ep.token, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }) });
      return (await r.json()).result;
    };
    const gw = (m, p) => vscode.commands.executeCommand("_codemcp.gatewayRequest", m, p ?? {});
    const decide = (d) => vscode.commands.executeCommand("_codemcp.testApprovalDecision", d);
    const errCode = (r) => r?.structuredContent?.error?.code;
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (f, what, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) assert.fail("timed out waiting for " + what); await sleepMs(150); } };
    const LONG = 'node -e "setTimeout(function(){},120000)"';
    try {
      // default: asks; the answer comes from the (non-production) test hook
      assert.equal((await gw("policy.get")).mode, "ask", "a fresh workspace asks for approval");
      await decide("allowOnce");
      const asked = await call("run_command", { command: "echo ask-mode" });
      assert.equal(asked.isError, false, JSON.stringify(asked));
      // read only: refused before any prompt, reads still work
      await decide("allowOnce");
      assert.equal((await gw("policy.set", { mode: "read_only" })).mode, "read_only");
      const denied = await call("write_file", { path: "ops-denied.txt", content: "x" });
      assert.equal(errCode(denied), "ApprovalDenied", JSON.stringify(denied));
      assert.ok(!fs.existsSync(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, "ops-denied.txt")), "nothing was written");
      assert.equal((await call("read_file", { path: "a.txt" })).isError, false);
      // auto execute: a command runs without any prompt even though a prompt would be denied; a write still asks (and is denied here)
      await decide("deny");
      assert.equal((await gw("policy.set", { mode: "auto_execute" })).mode, "auto_execute");
      assert.equal((await call("run_command", { command: "echo auto-mode" })).isError, false, "auto execute does not ask");
      assert.equal(errCode(await call("write_file", { path: "ops-denied.txt", content: "x" })), "ApprovalDenied", "writes still ask");
      // Full Control needs the person's confirmation on the wire
      await assert.rejects(() => gw("policy.set", { mode: "full_control" }), /confirm/i);
      assert.equal((await gw("policy.set", { mode: "full_control", confirmed: true })).mode, "full_control");
      assert.equal((await call("run_command", { command: "echo full-mode" })).isError, false);
      const audit = (await gw("audit.list", { limit: 20 })).events;
      assert.ok(audit.some((e) => e.tool === "run_command" && e.approval === "auto" && e.mode === "full_control"), "the audit says it was automatic and under which mode");
      assert.ok(!JSON.stringify(audit).includes("full-mode"), "no command text in the audit");
      // The durable call history (window-only `trace.*`): the same call, with the exact result as returned and the approval path.
      // The history is written behind the reply, and the auto-execute command above is also an automatic run_command, so wait
      // for the full-control one by its mode.
      const hist = await until(async () => { const l = await gw("trace.list", { scope: "all", limit: 50 }); return l.calls.find((c) => c.tool === "run_command" && c.approval === "auto" && c.mode === "full_control" && c.status === "completed"); }, "the full-control command in the call history");
      assert.equal(hist.ingress.length > 0, true);
      const out = await gw("trace.payload", { spanId: hist.spanId, kind: "output", maxBytes: 8192 });
      assert.ok(out.text.includes("full-mode"), "the stored result is what the call returned");
      const refused = (await gw("trace.list", { scope: "all", status: "denied", limit: 50 })).calls.find((c) => c.tool === "write_file");
      assert.ok(refused && refused.output.state === "not_applicable", "a refused call is recorded with no output");
      assert.ok((await gw("trace.health")).available === true);

      // operations: a real long-running process is listed, blocks deactivation, is stopped and confirmed
      const started = await call("process_start", { command: LONG });
      assert.equal(started.isError, false, JSON.stringify(started));
      const procId = started.structuredContent.processId;
      const pid = (await call("process_status", { processId: procId })).structuredContent.pid;
      assert.ok(pid && alive(pid), "the process runs");
      const listed = await until(async () => (await gw("operations.list", {})).items.find((i) => i.id === procId), "the process in the operation list " + procId + " " + JSON.stringify(await gw("operations.list", {})));
      assert.equal(listed.kind, "process");
      assert.equal(listed.state, "running");
      assert.ok(listed.parentId, "linked to the call that started it");
      assert.ok(!JSON.stringify(listed).includes("120000"), "no command line in the operation view");
      const gen = (await vscode.commands.executeCommand("_codemcp.getStatus")).coordination.generation;
      await assert.rejects(() => gw("coordinator.deactivate", { generation: gen }), /operation|busy|running/i);
      assert.ok((await gw("operations.blockers")).blockers.some((b) => b.id === procId));
      const stop = await gw("operations.stop", { id: procId });
      assert.ok(["cancelled", "terminating", "cancel_requested", "completed", "failed"].includes(stop.operation.state), JSON.stringify(stop));
      await until(async () => !alive(pid), "the process tree to end");
      await until(async () => (await gw("operations.list", { kind: "process" })).items.find((i) => i.id === procId)?.confirmed === true, "the stop to be confirmed");
      assert.equal((await gw("operations.blockers")).canDeactivate, true);

      // Stop eligible & Deactivate: quiesces, stops, confirms, releases
      const second = await call("process_start", { command: LONG });
      const pid2 = (await call("process_status", { processId: second.structuredContent.processId })).structuredContent.pid;
      await gw("coordinator.deactivate", { generation: gen, stopEligible: true });
      await until(async () => !alive(pid2), "the second process to be stopped by deactivation");
      await waitForStatus((x) => x.coordination.state === "none", 15000, "the workspace to be released");
      assert.equal(errCode(await call("run_command", { command: "echo after" })), "NotActive", "nothing runs on a released workspace");
      await vscode.commands.executeCommand("_codemcp.activate");
      await waitForStatus((x) => x.coordination.role === "holder", 20000, "this window to become active again");
      assert.equal((await gw("policy.get")).mode, "full_control", "the mode belongs to the workspace and survives deactivation");
    } finally {
      await gw("policy.set", { mode: "ask" }).catch(() => undefined);
      await decide(undefined);
    }
    globalThis.__cmOps = true;
  }

  // The real editor adapter: every tool, executed on the workspace host through the lease-fenced bridge. (Policy and
  // approval live in the gateway and are covered by its tests; these calls start at the host's final fence.)
  {
    // These calls skip the UI, which holds a call back until the host has the lease; one that takes the gateway's way waits for it.
    await vscode.commands.executeCommand("_codemcp.workspaceInfo");
    const st = await vscode.commands.executeCommand("_codemcp.getStatus");
    const me = st.coordination.windows.find((w) => w.windowId === st.windowInstanceId);
    let n = 0;
    const CATS = { read_file: "read", changes_list: "read", list_files: "read", search_text: "read", get_diagnostics: "read", problem_trace: "read", find_symbols: "read", go_to_definition: "read", find_references: "read", ast_search: "read", ast_grammars: "read", ast_grammar_install: "network", debug_sessions: "read", debug_launch: "execute", debug_adopt: "control", debug_control: "control", debug_inspect: "read", debug_evaluate: "execute", debug_breakpoints: "read", debug_breakpoint_add: "control", debug_breakpoint_remove: "control", process_start: "execute", process_status: "read", process_output: "read", process_list: "read", process_cancel: "control", test_discover: "read", test_run: "execute", test_status: "read", test_failures: "read", test_cancel: "control", edit_lines: "write", edit_apply: "write", lsp_rename: "read", ast_rewrite: "read", find_implementations: "read", document_symbols: "read", hover: "read", code_actions: "read", git_status: "read", git_hunks: "read", git_show: "read", git_conflicts: "read", git_resolve_preview: "read", git_commit_plan: "read", git_commit_apply: "write", git_diff: "read", git_log: "read", skill_list: "read", skill_read: "read", project_context: "read", memory_search: "read", memory_list: "read", memory_save: "write", learn: "write", memory_update: "write", memory_delete: "write", experiment_prepare: "execute", experiment_run: "execute", experiment_results: "read", experiment_compare: "read", experiment_cancel: "control", review_diff: "read", review_commit: "read", review_branch: "read", review_import: "read", review_status: "read", resource_read: "read", resource_list: "read", edit_file: "write", write_file: "write", delete_path: "write", rename_path: "write", run_command: "execute" };
    const tool = (name, args) => vscode.commands.executeCommand("_codemcp.bridgeCall", "exec", {
      requestId: "suite-" + ++n, operationId: "suite-op-" + n, callerId: "suite", windowInstanceId: st.windowInstanceId, workspaceIdentity: me.workspaceIdentity,
      activationGeneration: st.coordination.generation, tool: name, category: CATS[name], args, deadlineUnixMs: Date.now() + 60000,
    });
    const sc = async (name, args) => (await tool(name, args)).structuredContent;
    const folder = vscode.workspace.workspaceFolders[0].uri;
    const readText = async (rel) => new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, rel)));

    // read-side tools
    const lf = await sc("list_files", { pattern: "*.txt" });
    assert.ok(lf.files.includes("a.txt"), JSON.stringify(lf));
    const hit = await sc("search_text", { query: "hello", glob: "*.txt" });
    assert.ok(hit.matches.some((m) => m.path === "a.txt"), JSON.stringify(hit));

    // edit through the editor: dirty buffer, version check, disk untouched until saved
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, "a.txt"));
    const diskBefore = await readText("a.txt");
    const first = await sc("edit_file", { path: "a.txt", edits: [{ oldText: "hello", newText: "HELLO" }] });
    assert.equal(first.dirty, true);
    assert.ok(doc.getText().includes("HELLO"), "the editor buffer changed");
    assert.equal(await readText("a.txt"), diskBefore, "disk untouched until the user saves");
    await assert.rejects(() => tool("edit_file", { path: "a.txt", expectedVersion: first.version - 1, edits: [{ oldText: "HELLO", newText: "x" }] }), /Conflict|version/);
    const rf = await sc("read_file", { path: "a.txt" });
    assert.equal(rf.source, "editorBuffer");
    assert.equal(rf.version, first.version);
    await sc("edit_file", { path: "a.txt", expectedVersion: first.version, edits: [{ oldText: "HELLO", newText: "hello" }], save: true });
    assert.equal(doc.isDirty, false);
    assert.equal(await readText("a.txt"), diskBefore, "round trip restored the file");

    // an unsaved document is found by a name VS Code spells differently in a URI, and (where the file system says so) in another case
    const put = (rel, text) => vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder, rel), new TextEncoder().encode(text));
    await put("suite/(group)/a (1)'s!.txt", "one\ntwo\n");
    const odd = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, "suite/(group)/a (1)'s!.txt"));
    const shift = new vscode.WorkspaceEdit();
    shift.insert(odd.uri, new vscode.Position(0, 0), "unsaved\n");
    await vscode.workspace.applyEdit(shift);
    for (const p of ["suite/(group)/a (1)'s!.txt", ...(process.platform === "linux" ? [] : ["SUITE/(group)/A (1)'s!.txt"])]) {
      const r = await sc("read_file", { path: p });
      assert.ok(r.source === "editorBuffer" && r.dirty === true, p + ": " + JSON.stringify(r));
      const upper = odd.getText().includes("TWO");
      const e = await sc("edit_file", { path: p, edits: [upper ? { oldText: "TWO", newText: "two" } : { oldText: "two", newText: "TWO" }] });
      assert.equal(e.verified, true);
      assert.equal(odd.getText(), upper ? "unsaved\none\ntwo\n" : "unsaved\none\nTWO\n");
    }
    assert.equal(await readText("suite/(group)/a (1)'s!.txt"), "one\ntwo\n", "the disk is untouched");

    // a closed file that mixes line endings: the editor evens them out, so an edit planned on the disk text is refused untouched
    const mixedText = "a\r\nb\r\nc\r\nlimit = 10;\nd\n";
    for (const name of ["edit_file", "edit_lines"]) {
      const rel = "suite/mixed-" + name + ".txt";
      await put(rel, mixedText);
      const args = async () => {
        if (name === "edit_file") return { path: rel, edits: [{ oldText: "limit = 10;", newText: "limit = 20;" }], save: true };
        const text = String((await tool("read_file", { path: rel, anchors: true })).content[0].text);
        return { path: rel, edits: [{ op: "replace", start: /^4#[0-9a-f]{4}/m.exec(text)[0], lines: ["limit = 20;"] }], save: true };
      };
      const planned = await args();
      await assert.rejects(() => tool(name, planned), /Conflict|planned on/);
      assert.equal(await readText(rel), mixedText, name + " wrote nothing");
      assert.equal((await sc(name, await args())).verified, true);
      assert.equal(await readText(rel), "a\r\nb\r\nc\r\nlimit = 20;\r\nd\r\n");
    }

    // two edits of one closed file at once: each lands in the right place or is refused
    await put("suite/pair.txt", "one two three four\n");
    const pair = await Promise.allSettled([["two", "a much longer word"], ["three", "3"]].map(([oldText, newText]) => tool("edit_file", { path: "suite/pair.txt", edits: [{ oldText, newText }], save: true })));
    const landed = pair.map((r) => r.status === "fulfilled");
    assert.ok(landed.some(Boolean), JSON.stringify(pair));
    assert.equal(await readText("suite/pair.txt"), `one ${landed[0] ? "a much longer word" : "two"} ${landed[1] ? "3" : "three"} four\n`);

    // several new lines in a CRLF file, and a file with a byte order mark: verified, one revision open or closed
    await put("suite/crlf.txt", "\uFEFFone\r\ntwo\r\n");
    const closedRevision = (await sc("read_file", { path: "suite/crlf.txt" })).revision;
    const crlf = await sc("edit_file", { path: "suite/crlf.txt", expectedRevision: closedRevision, edits: [{ oldText: "one", newText: "1a\n1b" }], save: true });
    assert.equal(crlf.verified, true, JSON.stringify(crlf));
    assert.equal((await sc("read_file", { path: "suite/crlf.txt" })).revision, crlf.revisionAfter);
    assert.equal((await sc("changes_list", { path: "suite/crlf.txt" })).changes[0].evidence, "verified");
    assert.equal(await readText("suite/crlf.txt"), "1a\r\n1b\r\ntwo\r\n");

    // bytes that are not UTF-8 are read with a flag and never written back
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x0a]);
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder, "suite/latin1.txt"), latin1);
    assert.equal((await sc("read_file", { path: "suite/latin1.txt" })).lossy, true);
    await assert.rejects(() => tool("edit_file", { path: "suite/latin1.txt", edits: [{ oldText: "x", newText: "y" }], save: true }), /not UTF-8 text/);
    assert.deepEqual([...(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, "suite/latin1.txt")))], [...latin1]);

    // format on save: the reported revision is the one of the saved text
    await put("suite/tidy.suitefmt", "one\ntwo   \n");
    const formatter = vscode.languages.registerDocumentFormattingEditProvider({ pattern: "**/*.suitefmt" }, { provideDocumentFormattingEdits: (doc) => [vscode.TextEdit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), doc.getText().replace(/ +$/gm, ""))] });
    const editorSettings = vscode.workspace.getConfiguration("editor");
    await editorSettings.update("formatOnSave", true, vscode.ConfigurationTarget.Global);
    try {
      const tidy = await sc("edit_file", { path: "suite/tidy.suitefmt", edits: [{ oldText: "one", newText: "ONE" }], save: true });
      assert.equal(await readText("suite/tidy.suitefmt"), "ONE\ntwo\n");
      assert.ok(tidy.verified && tidy.changedOnSave, JSON.stringify(tidy));
      assert.equal(tidy.revisionAfter, (await sc("read_file", { path: "suite/tidy.suitefmt" })).revision);
    } finally {
      await editorSettings.update("formatOnSave", undefined, vscode.ConfigurationTarget.Global);
      formatter.dispose();
    }

    // a command changes a loaded file (same length) and an edit follows at once: both changes survive, or the edit is refused
    await put("suite/behind.txt", "alpha\nend\n");
    await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, "suite/behind.txt"));
    await sc("run_command", { command: "printf 'gamma\\nend\\n' > suite/behind.txt" });
    assert.equal(String((await tool("read_file", { path: "suite/behind.txt" })).content[0].text), "gamma\nend\n", "a read never returns the old text");
    const chased = await tool("edit_file", { path: "suite/behind.txt", edits: [{ oldText: "end", newText: "END" }], save: true }).then(() => "landed", (e) => String(e));
    assert.ok(chased === "landed" || /Conflict|changed on disk/.test(chased), chased);
    assert.equal(await readText("suite/behind.txt"), chased === "landed" ? "gamma\nEND\n" : "gamma\nend\n");

    // create, rename, delete
    await sc("write_file", { path: "suite/new.txt", content: "created" });
    assert.equal(await readText("suite/new.txt"), "created");
    await assert.rejects(() => tool("write_file", { path: "suite/new.txt", content: "again" }), /Conflict|exists/);
    await sc("rename_path", { from: "suite/new.txt", to: "suite/renamed.txt" });
    assert.equal(await readText("suite/renamed.txt"), "created");
    await assert.rejects(() => vscode.workspace.fs.stat(vscode.Uri.joinPath(folder, "suite/new.txt")));

    // unsaved text: not replaced without its version, and still unsaved under a new name (also one that differs only in letter case)
    await sc("edit_file", { path: "suite/renamed.txt", edits: [{ oldText: "created", newText: "typed" }] });
    await assert.rejects(() => tool("write_file", { path: "suite/renamed.txt", content: "lost", overwrite: true }), /Conflict|unsaved/);
    let unsavedName = "suite/renamed.txt";
    for (const to of ["suite/moved.txt", ...(process.platform === "linux" ? [] : ["suite/Moved.txt"])]) {
      const mv = await sc("rename_path", { from: unsavedName, to });
      assert.equal(mv.dirty, true, JSON.stringify(mv));
      const rec = (await sc("changes_list", { limit: 1 })).changes[0].files[0];
      assert.ok(rec.path === to && rec.dirty === true && rec.saved === false, JSON.stringify(rec));
      const moved = await tool("read_file", { path: to });
      assert.ok(moved.structuredContent.dirty === true && moved.content[0].text === "typed", JSON.stringify(moved));
      assert.ok((await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(folder, "suite"))).some(([name]) => "suite/" + name === to), to);
      unsavedName = to;
    }
    await assert.rejects(() => tool("delete_path", { path: "suite" }), /Conflict|recursive|delete/);
    await sc("delete_path", { path: "suite", recursive: true });
    await assert.rejects(() => vscode.workspace.fs.stat(vscode.Uri.joinPath(folder, "suite")));

    // structural search runs in the native grammar module inside the real extension host
    await sc("write_file", { path: "suite/shape.ts", content: "// legacy(1)\nlegacy(2);\nclass K { m() {} }\n" });
    const gr = await sc("ast_grammars", {});
    assert.equal(gr.total, 57);
    assert.equal(gr.linked, 18);
    const as = await sc("ast_search", { pattern: "legacy($A)", glob: "suite/*.ts" });
    assert.deepEqual(as.matches.map((m) => [m.path, m.captures.A.text]), [["suite/shape.ts", "2"]], JSON.stringify(as));
    const ol = await sc("document_symbols", { path: "suite/shape.ts" });
    assert.ok(/^ast:typescript$|documentSymbolProvider/.test(ol.source) && ol.symbols.some((x) => x.name === "K"), JSON.stringify(ol));
    // anchored edit on the real editor buffer: dirty, undoable, disk untouched; stale anchors refuse everything
    const anc = await sc("read_file", { path: "suite/shape.ts", anchors: true });
    const anchorOf = async (n) => new RegExp("^" + n + "#[0-9a-f]{4}", "m").exec(String((await tool("read_file", { path: "suite/shape.ts", anchors: true })).content[0].text))[0];
    const line2 = await anchorOf(2);
    const shapeDoc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, "suite/shape.ts"));
    const el = await sc("edit_lines", { path: "suite/shape.ts", expectedRevision: anc.revision, edits: [{ op: "replace", start: line2, lines: ["modern(2);"] }] });
    assert.equal(el.dirty, true);
    assert.ok(shapeDoc.getText().includes("modern(2);") && !(await readText("suite/shape.ts")).includes("modern(2);"), "the editor buffer changed, the disk did not");
    await assert.rejects(() => tool("edit_lines", { path: "suite/shape.ts", edits: [{ op: "replace", start: line2, lines: ["again"] }] }), /Conflict|changed since the anchors/);

    // proposals: structural rewrite and language-server rename through one all-or-nothing WorkspaceEdit
    await sc("write_file", { path: "suite/second.ts", content: "legacy(5);\n" });
    const pr = await sc("ast_rewrite", { pattern: "legacy($A)", replacement: "fresh($A)", glob: "suite/second.ts" });
    assert.equal(pr.fileCount, 1);
    assert.equal(await readText("suite/second.ts"), "legacy(5);\n", "a preview changes nothing");
    const ap = await sc("edit_apply", { proposalId: pr.proposalId });
    assert.equal(ap.applied, 1);
    const second = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, "suite/second.ts"));
    assert.equal(second.getText(), "fresh(5);\n");
    const pr2 = await sc("ast_rewrite", { pattern: "fresh($A)", replacement: "newest($A)", path: "suite/second.ts" });
    // the user types in the buffer after the preview: the proposal is stale and nothing is applied
    const typed = new vscode.WorkspaceEdit();
    typed.insert(second.uri, new vscode.Position(0, 0), "// typed\n");
    await vscode.workspace.applyEdit(typed);
    await assert.rejects(() => tool("edit_apply", { proposalId: pr2.proposalId }), /Conflict|stale/);
    assert.equal(second.getText(), "// typed\nfresh(5);\n", "the stale proposal changed nothing");
    const undo = new vscode.WorkspaceEdit();
    undo.delete(second.uri, new vscode.Range(0, 0, 1, 0));
    await vscode.workspace.applyEdit(undo);
    const renameSub = vscode.languages.registerRenameProvider({ pattern: "**/*.ts" }, { provideRenameEdits: (doc, pos, newName) => { const we = new vscode.WorkspaceEdit(); we.replace(doc.uri, new vscode.Range(0, 0, 0, 5), newName); return we; } });
    try {
      const rn = await sc("lsp_rename", { path: "suite/second.ts", line: 1, column: 1, newName: "renamed" });
      assert.equal(rn.kind, "rename");
      await sc("edit_apply", { proposalId: rn.proposalId });
      assert.ok(second.getText().startsWith("renamed"), second.getText());
      await assert.rejects(() => tool("edit_apply", { proposalId: rn.proposalId }), /InvalidRequest|no such edit proposal/);
    } finally {
      renameSub.dispose();
    }
    const refuseSub = vscode.languages.registerRenameProvider({ pattern: "**/*.ts" }, { provideRenameEdits: () => Promise.reject(new Error("No references found at position")) });
    try {
      await assert.rejects(() => tool("lsp_rename", { path: "suite/second.ts", line: 1, column: 1, newName: "renamed" }), /the language server refused the rename: No references found/);
    } finally {
      refuseSub.dispose();
    }
    await sc("delete_path", { path: "suite", recursive: true });

    // outside-root and traversal attempts are refused before anything is touched
    for (const p of ["../outside.txt", "/etc/passwd", "C:/Windows/win.ini", "a.txt/../../x"]) {
      await assert.rejects(() => tool("write_file", { path: p, content: "pwn" }), /InvalidRequest|relative|outside|traversal|path/i, p);
    }

    // diagnostics and language-provider tools, with providers registered by this suite (the editor's real code paths)
    const diags = vscode.languages.createDiagnosticCollection("suite");
    diags.set(vscode.Uri.joinPath(folder, "a.txt"), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 3), "suite problem", vscode.DiagnosticSeverity.Error)]);
    const d = await sc("get_diagnostics", { path: "a.txt" });
    assert.ok(d.diagnostics.some((x) => x.message === "suite problem" && x.severity === "error" && x.line === 1), JSON.stringify(d));
    const selector = { pattern: "**/*.txt" };
    const target = new vscode.Location(vscode.Uri.joinPath(folder, "a.txt"), new vscode.Position(0, 0));
    const subs = [
      vscode.languages.registerWorkspaceSymbolProvider({ provideWorkspaceSymbols: () => [new vscode.SymbolInformation("suiteSymbol", vscode.SymbolKind.Function, "", target)] }),
      vscode.languages.registerDefinitionProvider(selector, { provideDefinition: () => target }),
      vscode.languages.registerReferenceProvider(selector, { provideReferences: () => [target, new vscode.Location(target.uri, new vscode.Position(0, 2))] }),
      vscode.languages.registerImplementationProvider(selector, { provideImplementation: () => target }),
      vscode.languages.registerHoverProvider(selector, { provideHover: () => new vscode.Hover(new vscode.MarkdownString("suite hover text")) }),
      vscode.languages.registerDocumentSymbolProvider(selector, { provideDocumentSymbols: () => [new vscode.DocumentSymbol("outer", "detail", vscode.SymbolKind.Class, new vscode.Range(0, 0, 0, 5), new vscode.Range(0, 0, 0, 5))] }),
      vscode.languages.registerCodeActionsProvider(selector, { provideCodeActions: () => [Object.assign(new vscode.CodeAction("suite fix", vscode.CodeActionKind.QuickFix), { edit: new vscode.WorkspaceEdit(), isPreferred: true })] }),
    ];
    try {
      const sy = await sc("find_symbols", { query: "suite" });
      assert.ok(sy.symbols.some((x) => x.name === "suiteSymbol" && x.path === "a.txt"), JSON.stringify(sy));
      const df = await sc("go_to_definition", { path: "a.txt", line: 1, column: 1 });
      assert.ok(df.locations.some((x) => x.path === "a.txt"), JSON.stringify(df));
      const rr = await sc("find_references", { path: "a.txt", line: 1, column: 1 });
      // The declaration is left out unless asked for.
      assert.deepEqual(rr.locations.map((x) => x.column), [3], JSON.stringify(rr));
      assert.equal((await sc("find_references", { path: "a.txt", line: 1, column: 1, includeDeclaration: true })).count, 2);
      const im = await sc("find_implementations", { path: "a.txt", line: 1, column: 1 });
      assert.ok(im.locations.some((x) => x.path === "a.txt"), JSON.stringify(im));
      const hv = await sc("hover", { path: "a.txt", line: 1, column: 1 });
      assert.ok(hv.hover.some((x) => x.includes("suite hover text")), JSON.stringify(hv));
      const ds = await sc("document_symbols", { path: "a.txt" });
      assert.equal(ds.source, "documentSymbolProvider");
      assert.ok(ds.symbols.some((x) => x.name === "outer" && x.kind === "Class" && x.startLine === 1), JSON.stringify(ds));
      const ca = await sc("code_actions", { path: "a.txt", startLine: 1 });
      assert.ok(ca.actions.some((x) => x.title === "suite fix" && x.isPreferred && x.hasEdit), JSON.stringify(ca));
      // A file no editor has loaded: the code action command of VS Code refuses it unless it is opened first.
      const unloaded = vscode.Uri.joinPath(folder, "unloaded.txt");
      await vscode.workspace.fs.writeFile(unloaded, Buffer.from("not loaded\n"));
      try {
        assert.ok(!vscode.workspace.textDocuments.some((x) => x.uri.toString() === unloaded.toString()));
        assert.ok((await sc("code_actions", { path: "unloaded.txt", startLine: 1 })).actions.some((x) => x.title === "suite fix"));
      } finally {
        await vscode.workspace.fs.delete(unloaded);
      }
      const ro = await sc("read_file", { path: "a.txt", outline: true });
      assert.ok(/^sha256:[0-9a-f]{64}$/.test(ro.revision) && ro.outline.length === 1, JSON.stringify(ro));
      const lr = await sc("read_file", { path: "a.txt", startLine: 1, endLine: 1 });
      assert.equal(lr.startLine, 1);
      assert.equal(lr.revision, ro.revision, "the revision identifies the text, not the call");

      // "Copy prompt": the hover link and Quick Fix exist in the editor but never in what an agent reads back.
      const uri = vscode.Uri.joinPath(folder, "a.txt");
      const captured = await vscode.commands.executeCommand("_codemcp.bridgeCall", "problem.capture", { kind: "diagnostics", items: [{ uri: uri.toString(), line: 1, column: 1, severity: "error", message: "suite problem" }] });
      const traced = await sc("problem_trace", { id: captured.ids[0] });
      assert.equal(traced.stillPresent, true, JSON.stringify(traced));
      const shown = await vscode.commands.executeCommand("vscode.executeHoverProvider", uri, new vscode.Position(0, 1));
      assert.ok(shown.some((h) => h.contents.some((c) => String(c.value).includes("command:codemcp.problem.copyPrompt"))), "the hover offers the prompt");
      assert.ok(!(await sc("hover", { path: "a.txt", line: 1, column: 1 })).hover.some((x) => x.includes("codemcp.problem")));
      const offered = await vscode.commands.executeCommand("vscode.executeCodeActionProvider", uri, new vscode.Range(0, 0, 0, 3));
      assert.ok(offered.some((x) => x.command?.command === "codemcp.problem.copyPrompt"), "the Quick Fix is offered");
      assert.ok(!(await sc("code_actions", { path: "a.txt", startLine: 1 })).actions.some((x) => /CodeMCP/.test(x.title)));
      await vscode.commands.executeCommand("codemcp.problem.copyPrompt", { uri: uri.toString(), line: 1, column: 1 });
      assert.match(await vscode.env.clipboard.readText(), /problem_trace/);
    } finally {
      for (const x of subs) x.dispose();
      diags.dispose();
    }

    // commands run on the workspace host, visible in a CodeMCP terminal, with the real exit code
    const ok = await sc("run_command", { command: "echo suite-ran" });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.executionMode, "managed-process-terminal");
    assert.ok((await tool("run_command", { command: "echo suite-ran" })).content[0].text.includes("suite-ran"));
    assert.ok(vscode.window.terminals.some((t) => t.name.startsWith("CodeMCP:")), "the command is visible in a terminal");
    assert.equal((await sc("run_command", { command: "exit 3" })).exitCode, 3, "a failing command is not reported as success");

    // Execution logs: input and both streams of a run are kept apart from its terminal, open read-only beside the editor, and
    // are cleaned by workspace or for all workspaces.
    {
      const logs = () => vscode.commands.executeCommand("_codemcp.bridgeCall", "inspect.logs", {});
      const marker = "log-marker-" + Date.now();
      await sc("run_command", { command: `echo ${marker}-out && echo ${marker}-err 1>&2` });
      const listed = await logs();
      const mine = listed.logs.find((l) => l.title.includes(marker));
      assert.ok(mine, "the run has a log: " + JSON.stringify(listed.logs.map((l) => l.title)));
      assert.equal(mine.state, "ended");
      assert.equal(listed.currentWorkspace, mine.workspace);
      const read = await vscode.commands.executeCommand("_codemcp.bridgeCall", "inspect.logRead", { id: mine.id });
      assert.ok(read.text.includes("input not recorded"), read.text); // input logging is off by default
      assert.ok(!read.text.includes("in  | echo"), read.text);
      assert.ok(read.text.includes("out | " + marker + "-out"), read.text);
      assert.ok(read.text.includes("err | " + marker + "-err"), read.text);
      await vscode.commands.executeCommand("codemcp.logs.open", mine.id);
      const shown = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === "codemcp-log");
      assert.ok(shown && shown.document.uri.scheme === "codemcp-log", "the log is open in a read-only document");
      assert.ok(shown.document.getText().includes(marker + "-out"));
      assert.notEqual(shown.viewColumn, undefined);
      await vscode.commands.executeCommand("codemcp.logs.clearWorkspace");
      assert.equal((await logs()).logs.filter((l) => l.title.includes(marker)).length, 0, "cleaning this workspace removed its logs");
      await assert.rejects(() => vscode.commands.executeCommand("_codemcp.bridgeCall", "inspect.logRead", { id: mine.id }), /no such log|InvalidRequest/i);
      await sc("run_command", { command: "echo " + marker + "-again" });
      assert.ok((await logs()).logs.length > 0);
      await vscode.commands.executeCommand("codemcp.logs.clearAll");
      assert.equal((await logs()).logs.length, 0, "cleaning all workspaces leaves nothing");
    }

    // background processes and test runs through the real host: real exit codes, staged cancellation, visible terminals
    // (process.execPath is the editor binary here, not node: only shell builtins and system tools are used)
    const sleeper = process.platform === "win32" ? "ping -n 40 127.0.0.1 > nul" : "sleep 40";
    const bg = await sc("process_start", { command: sleeper });
    assert.equal(bg.state, "running");
    const cancelled = await sc("process_cancel", { processId: bg.processId });
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.cancel, "confirmed");
    const failedRun = await sc("test_run", { command: "exit 3" });
    assert.equal(failedRun.state, "failed");
    assert.equal(failedRun.exitCode, 3);
    assert.equal((await sc("test_run", { command: "exit 0" })).state, "passed");

    // Debugging through the public Debug API against a real adapter (a Debug Adapter Protocol fixture run inline by the editor)
    const waitFor = async (f, what) => { for (let i = 0; i < 80; i++) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error("timed out waiting for " + what); };
    const program = vscode.Uri.joinPath(folder, "a.txt").fsPath;
    const dbgBp = await sc("debug_breakpoint_add", { path: "a.txt", line: 1 });
    await assert.rejects(() => tool("debug_launch", { configuration: "no such configuration" }), /could not start this debug configuration/);
    const launched = await sc("debug_launch", { configuration: { type: "codemcp-fixture", request: "launch", name: "Fixture", program } });
    assert.equal(launched.origin, "codemcp");
    assert.equal(launched.capabilities.supportsEvaluateForHovers, true, JSON.stringify(launched));
    const dsid = launched.sessionId;
    const stack = await waitFor(async () => { const r = await sc("debug_inspect", { sessionId: dsid, what: "stack" }).catch(() => undefined); return r && r.frames.length > 0 ? r : undefined; }, "a stopped thread");
    assert.equal(stack.frames[0].name, "main");
    assert.equal(stack.frames[0].line, 2);
    const scopes = await sc("debug_inspect", { sessionId: dsid, what: "scopes", frameId: stack.frames[0].id });
    const vars = await sc("debug_inspect", { sessionId: dsid, what: "variables", variablesReference: scopes.scopes[0].variablesReference });
    assert.equal(vars.variables.find((v) => v.name === "answer").value, "42");
    assert.ok(!vars.variables.find((v) => v.name === "apiKey").value.includes("abcdefghijklmnopqrstuvwxyz"), "secret-looking values are masked");
    assert.equal((await sc("debug_evaluate", { sessionId: dsid, expression: "answer + 1" })).result, "evaluated answer + 1");
    assert.equal((await sc("debug_control", { sessionId: dsid, action: "stepOver" })).action, "stepOver");
    assert.ok((await sc("debug_breakpoints", {})).breakpoints.some((b) => b.id === dbgBp.id && b.addedByCodeMcp), "the breakpoint is listed");
    assert.equal((await sc("debug_breakpoint_remove", { ids: [dbgBp.id] })).removed, 1);
    // a session the user starts is visible but refused until adopted
    const userStarted = await vscode.debug.startDebugging(vscode.workspace.workspaceFolders[0], { type: "codemcp-fixture", request: "launch", name: "User session", program });
    assert.ok(userStarted);
    const userSession = await waitFor(async () => (await sc("debug_sessions", {})).sessions.find((x) => x.name === "User session"), "the user's session");
    assert.equal(userSession.origin, "user");
    assert.equal(userSession.controllable, false);
    await assert.rejects(() => tool("debug_inspect", { sessionId: userSession.sessionId, what: "threads" }), /adopt/);
    await sc("debug_adopt", { sessionId: userSession.sessionId });
    assert.equal((await sc("debug_inspect", { sessionId: userSession.sessionId, what: "threads" })).threads[0].name, "main");
    for (const id of [dsid, userSession.sessionId]) await sc("debug_control", { sessionId: id, action: "terminate" });
    await waitFor(async () => (await sc("debug_sessions", {})).count === 0, "all sessions to end");
    await assert.rejects(() => tool("debug_control", { sessionId: dsid, action: "continue" }), /no such debug session/);

    // Memory (real Rust SQLite inside the real extension host), skills and context
    const saved = await sc("memory_save", { text: "Suite fact: staging deploys use blue-green", kind: "fact", confidence: 1 });
    assert.equal(saved.verified, false, "an MCP caller's memory is an unverified claim");
    assert.equal(saved.source, "assistant");
    const found = await sc("memory_search", { query: "blue green deploys" });
    assert.ok(found.memories.some((m) => m.id === saved.id), JSON.stringify(found));
    await assert.rejects(() => tool("memory_save", { text: "key sk-abcdefghijklmnopqrstuvwx" }), /credential|InvalidRequest/);
    // the editor user manages memory through the bridge (attributed to the user) and can verify
    const ident = me.workspaceIdentity;
    const verify = await vscode.commands.executeCommand("_codemcp.bridgeCall", "memory.call", { identity: ident, method: "update", args: { id: saved.id, verified: true } });
    assert.equal(verify.verified, true);
    const userSaved = await vscode.commands.executeCommand("_codemcp.bridgeCall", "memory.call", { identity: ident, method: "save", args: { text: "User-entered preference: tabs", kind: "preference", confidence: 1 } });
    assert.equal(userSaved.source, "user");
    assert.equal(userSaved.verified, true);
    const listing = await sc("memory_list", {});
    assert.ok(listing.memories.length >= 2);
    await sc("memory_delete", { id: saved.id });
    await vscode.commands.executeCommand("_codemcp.bridgeCall", "memory.call", { identity: ident, method: "delete", args: { id: userSaved.id } });
    const entries = await vscode.workspace.fs.readDirectory(folder);
    assert.ok(!entries.some(([n]) => /sqlite|memory|\.cm/i.test(n)), "no memory files land in the project: " + JSON.stringify(entries));

    await sc("write_file", { path: ".github/skills/suite-skill/SKILL.md", content: "---\nname: suite-skill\ndescription: A skill created by the suite. Use when testing.\n---\n# Suite skill\nDo the thing.\n" });
    await sc("write_file", { path: ".github/skills/suite-skill/notes.md", content: "resource text" });
    const sl = await sc("skill_list", {});
    assert.ok(sl.skills.some((x) => x.name === "suite-skill" && x.scope === "project"), JSON.stringify(sl));
    const sr = await tool("skill_read", { name: "/suite-skill" });
    assert.ok(sr.content[0].text.includes("Do the thing."));
    assert.deepEqual(sr.structuredContent.resources, ["notes.md"]);
    assert.equal((await tool("skill_read", { name: "suite-skill", resource: "notes.md" })).content[0].text, "resource text");
    await assert.rejects(() => tool("skill_read", { name: "suite-skill", resource: "../../../a.txt" }), /InvalidRequest|outside|traversal|path/i);
    // context includes the unsaved editor buffer state and the diagnostics provider
    const edit = await vscode.window.showTextDocument(doc);
    await edit.edit((b) => b.insert(new vscode.Position(0, 0), "CONTEXT-DIRTY-MARKER\n"));
    edit.selection = new vscode.Selection(0, 0, 0, 5);
    const pc = await tool("project_context", { include: ["editor", "skills", "tree"] });
    assert.ok(pc.content[0].text.includes("a.txt (unsaved changes)"), pc.content[0].text);
    assert.ok(pc.content[0].text.includes("suite-skill"), "skills appear in the context");
    assert.ok(pc.structuredContent.sources.every((x) => x.bytes <= x.budget + 400));
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
    await sc("delete_path", { path: ".github", recursive: true });

    // Git (the suite itself runs on the local machine, so it can only prepare a repository for local windows)
    if (!vscode.env.remoteName) {
      const cp = require("node:child_process");
      const dir = folder.fsPath;
      const gitq = (...a) => cp.execFileSync("git", a, { cwd: dir, stdio: "pipe" });
      gitq("init", "-q");
      gitq("-c", "user.name=Suite", "-c", "user.email=s@example.com", "add", "a.txt");
      gitq("-c", "user.name=Suite", "-c", "user.email=s@example.com", "commit", "-q", "-m", "suite commit");
      fs.appendFileSync(require("node:path").join(dir, "a.txt"), "changed\n");
      const gs = await sc("git_status", {});
      assert.ok(gs.entries.some((e) => e.path === "a.txt"), JSON.stringify(gs));
      assert.ok((await tool("git_diff", {})).content[0].text.includes("+changed"));
      const gl = await sc("git_log", {});
      assert.equal(gl.commits[0].subject, "suite commit");
    }
  }

  // deactivation fences the host immediately
  await vscode.commands.executeCommand("_codemcp.deactivate");
  await waitForStatus((x) => x.coordination.state === "none", 20000, "deactivation");
  await assert.rejects(() => vscode.commands.executeCommand("_codemcp.workspaceInfo"), /NotActive|no workspace is active/i);

  const cmds = await vscode.commands.getCommands(true);
  for (const c of ["codemcp.showStatus", "codemcp.activateHere", "codemcp.deactivate", "codemcp.pickWorkspace", "codemcp.restartGateway"]) assert.ok(cmds.includes(c), `${c} registered`);

  // restarting the owned gateway re-elects, reattaches and keeps the extension healthy
  const before = s.link.pid;
  await vscode.commands.executeCommand("_codemcp.restartGateway");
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
      await vscode.commands.executeCommand("_codemcp.restartGateway"); // the new gateway inherits the control-plane URL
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
      await vscode.commands.executeCommand("_codemcp.openaiRemoveKey");
      await waitForStatus((x) => x.openai && x.openai.state === undefined && x.openai.hasCredential === false, 20000, "tunnel removed");
    } finally {
      await vscode.workspace.getConfiguration("codemcp").update("openai.enabled", false, vscode.ConfigurationTarget.Global);
      await new Promise((r) => server.close(r));
    }
  }
  // Real Quick Tunnel through Cloudflare's edge, driven through the extension (opt-in: needs network; the gateway connects to Cloudflare itself).
  if (!vscode.env.remoteName && process.env.CODEMCP_LIVE_QUICK_TUNNEL === "1") {
    const q = await vscode.commands.executeCommand("_codemcp.cloudflareQuick");
    assert.ok(q.token && q.token.length >= 32);
    const st = await waitForStatus((x) => x.cloudflare && x.cloudflare.quick.state === "ready" && x.cloudflare.quick.routesReady && x.cloudflare.quick.url, 90000, "quick tunnel URL");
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
  // Local MCP HTTP is a runtime toggle: turning it off closes the endpoint and removes the descriptor; turning it on again rotates the token.
  if (!vscode.env.remoteName) {
    const before = await endpoint();
    const file = require("node:path").join(process.env.CODEMCP_STATE_DIR, "mcp-endpoint.json");
    await vscode.commands.executeCommand("codemcp.localHttp.disable");
    for (let i = 0; i < 120 && fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 250));
    assert.ok(!fs.existsSync(file), "turning Local MCP HTTP off removes the descriptor");
    const off = await waitForStatus((x) => x.localHttp && x.localHttp.enabled === false && x.localHttp.actual && x.localHttp.actual.enabled === false, 20000, "Local MCP HTTP off");
    assert.equal(off.localHttp.actual.url, null);
    await assert.rejects(() => fetch(before.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), "the closed endpoint accepts no connection");
    await vscode.commands.executeCommand("codemcp.localHttp.enable");
    const again = await endpoint();
    assert.notEqual(again.token, before.token, "turning it on again rotates the token");
  }
  record("both")({ noBridgeCommands: globalThis.__cmNoBridge === true, browserBackend: globalThis.__cmBrowserBackend ?? null, viewsChecked: globalThis.__cmViews === true, operationsRan: globalThis.__cmOps === true, browserRan: globalThis.__cmBrowserRan === true, gatewayPid: after.link.pid, remoteName: s.companion.hello.remoteName, platform: s.companion.hello.platform });
};
