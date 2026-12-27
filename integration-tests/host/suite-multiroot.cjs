"use strict";
/* global fetch */
// A real multi-root window: a .code-workspace of identical folders, reordered and replaced with updateWorkspaceFolders.
// The first folder never changes, so the extension host is not restarted. Approvals are answered by the test hook.
const { assert, vscode, sleep, waitForStatus, record } = require("./common.cjs");
const fs = require("node:fs");
const path = require("node:path");

const V = "2026-07-28";

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp");
  assert.ok(ui);
  await ui.activate();
  const config = vscode.workspace.getConfiguration("codemcp");
  await config.update("mcp.mode", "direct", vscode.ConfigurationTarget.Global);
  const status = await waitForStatus((s) => s.link?.state === "attached", 30_000, "the gateway link");
  await vscode.commands.executeCommand("_codemcp.activate");
  await waitForStatus((s) => s.coordination.role === "holder", 20_000, "this window to become active");
  await vscode.commands.executeCommand("_codemcp.testApprovalDecision", "allowOnce");

  const dirs = vscode.workspace.workspaceFolders.map((f) => f.uri.fsPath);
  assert.deepEqual(dirs.map((d) => path.basename(d)), ["app", "back", "front"], "the fixture workspace");
  const [app, back, front] = dirs;

  const epFile = path.join(process.env.CODEMCP_STATE_DIR, "mcp-endpoint.json");
  for (let i = 0; i < 120 && !fs.existsSync(epFile); i++) await sleep(250);
  const call = async (name, args = {}) => {
    const ep = JSON.parse(fs.readFileSync(epFile, "utf8"));
    const res = await fetch(ep.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": V, "mcp-method": "tools/call", "mcp-name": name },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    const body = await res.json();
    assert.ok(body.result, `${name}: ${JSON.stringify(body)}`);
    return body.result;
  };
  const ok = async (name, args) => {
    const r = await call(name, args);
    assert.equal(r.isError, false, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const refused = async (name, args, code) => {
    const r = await call(name, args);
    assert.equal(r.isError, true, `${name} must be refused: ${JSON.stringify(r)}`);
    if (code) assert.equal(r.structuredContent?.error?.code, code, JSON.stringify(r));
  };

  let first;
  for (let i = 0; i < 80 && first === undefined; i++) {
    const r = await call("workspace_info").catch(() => undefined);
    if (r && !r.isError) first = r.structuredContent;
    else await sleep(250);
  }
  assert.ok(first, "workspace_info answers");
  const idOf = (info) => Object.fromEntries(info.roots.map((r) => [r.name, r.id]));
  const ids = idOf(first);
  assert.equal(new Set(Object.values(ids)).size, 3);

  /** Applies a folder change in VS Code and waits until the gateway and host answer for the new list. */
  // `reactivate`: adding or removing a folder is another workspace, which ends the activation until the user activates it.
  const change = async (start, deleteCount, folders, reactivate = false) => {
    const before = (await ok("workspace_info")).structuredContent.rootTopology;
    const changed = new Promise((resolve) => {
      const sub = vscode.workspace.onDidChangeWorkspaceFolders(() => { sub.dispose(); resolve(); });
    });
    assert.ok(vscode.workspace.updateWorkspaceFolders(start, deleteCount, ...folders.map((d) => ({ uri: vscode.Uri.file(d) }))), "VS Code accepted the folder change");
    await changed;
    if (reactivate) {
      await waitForStatus((s) => s.coordination.role !== "holder", 20_000, "the activation to end");
      await vscode.commands.executeCommand("_codemcp.activate");
      await waitForStatus((s) => s.coordination.role === "holder", 20_000, "this window to become active again");
    }
    for (let i = 0; i < 80; i++) {
      const r = await call("workspace_info");
      if (!r.isError && r.structuredContent.rootTopology !== before) return r.structuredContent;
      await sleep(250);
    }
    assert.fail("the gateway did not follow the folder change");
  };

  await refused("write_file", { path: "unnamed.txt", content: "x" });
  await ok("write_file", { path: "by-id.txt", content: "back", rootId: ids.back });
  assert.equal(fs.readFileSync(path.join(back, "by-id.txt"), "utf8"), "back");
  assert.ok(!fs.existsSync(path.join(app, "by-id.txt")) && !fs.existsSync(path.join(front, "by-id.txt")));
  const proposal = await ok("ast_rewrite", { pattern: "const needle = 1", replacement: "const needle = 2", path: "n.ts", rootId: ids.back });

  // Reorder the later folders only.
  const swapped = await change(1, 2, [front, back]);
  assert.deepEqual(swapped.roots.map((r) => r.name), ["app", "front", "back"]);
  assert.deepEqual(idOf(swapped), ids, "ids follow their folders");
  await refused("write_file", { path: "stale.txt", content: "x", root: 1, rootTopology: first.rootTopology }, "WorkspaceChanged");
  // Applied to the folder it was previewed in, or refused; never to the folder now at its old index.
  await call("edit_apply", { proposalId: proposal.structuredContent.proposalId, save: true });
  for (const d of [app, front]) assert.equal(fs.readFileSync(path.join(d, "n.ts"), "utf8"), "const needle = 1;\n");
  await ok("write_file", { path: "after.txt", content: "back", rootId: ids.back });
  assert.equal(fs.readFileSync(path.join(back, "after.txt"), "utf8"), "back");
  assert.equal((await ok("read_file", { path: "after.txt", rootId: ids.back })).content[0].text, "back");

  const restored = await change(1, 2, [back, front]);
  assert.equal(restored.rootTopology, first.rootTopology);
  assert.deepEqual(idOf(restored), ids);

  // Replace a folder by another of the same name and content.
  const other = path.join(path.dirname(app), "other", "back");
  fs.cpSync(back, other, { recursive: true });
  const replaced = await change(1, 1, [other], true);
  assert.notEqual(idOf(replaced).back, ids.back);
  await refused("write_file", { path: "gone.txt", content: "x", rootId: ids.back }, "WorkspaceChanged");
  await refused("write_file", { path: "gone.txt", content: "x", root: 1, rootTopology: first.rootTopology }, "WorkspaceChanged");
  for (const d of [app, back, front, other]) assert.ok(!fs.existsSync(path.join(d, "gone.txt")) && !fs.existsSync(path.join(d, "stale.txt")) && !fs.existsSync(path.join(d, "unnamed.txt")));

  await vscode.commands.executeCommand("_codemcp.testApprovalDecision", undefined);
  record("multiroot")({ gatewayPid: status.link.pid });
};
