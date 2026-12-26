"use strict";
// Capabilities in a real extension host: a project `.agents/mcp.json` with a fake stdio server goes from untrusted to
// connected, is narrowed for the session and switched off by the setting. Trust is given over the window's own gateway
// link (a test hook, absent from a Production install); no approval question is answered here.
const { assert, vscode, sleep, waitForStatus, record } = require("./common.cjs");
const fs = require("node:fs");
const path = require("node:path");

const request = (method, payload = {}) => vscode.commands.executeCommand("_codemcp.gatewayRequest", method, payload);

async function until(read, pred, what) {
  const end = Date.now() + 30_000;
  let last;
  while (Date.now() < end) {
    last = await read().catch((e) => ({ error: String(e?.message ?? e) }));
    if (pred(last)) return last;
    await sleep(250);
  }
  assert.fail(`timed out waiting for ${what}; last: ${JSON.stringify(last)}`);
}

const snapshot = () => request("capabilities.snapshot");
const server = (s) => s?.servers?.find((x) => x.alias === "fake");
const fakeTool = async () => (await request("capabilities.tools", { origin: "all" })).tools.find((t) => t.alias === "fake" && t.original === "echo");

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp");
  assert.ok(ui);
  await ui.activate();
  const status = await waitForStatus((s) => s.link?.state === "attached", 30_000, "the gateway link");
  await vscode.commands.executeCommand("_codemcp.activate");
  await waitForStatus((s) => s.coordination.role === "holder", 20_000, "this window to become active");

  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  fs.mkdirSync(path.join(root, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "mcp.json"), JSON.stringify({ schemaVersion: 1, servers: { fake: { transport: "stdio", command: "node", args: [path.join(__dirname, "..", "fixtures", "fake-mcp.cjs")] } } }, null, 2));

  // Found, shown with what it would run, and not started before the owner trusts it.
  const found = server(await until(snapshot, (s) => server(s) !== undefined, "the server in the snapshot"));
  assert.equal(found.state, "effective");
  assert.equal(found.trust, "untrusted");
  assert.equal(found.health, "stopped");
  assert.equal(found.sessionDisabled, false);
  assert.equal(found.review.argv[0], "node");

  await request("capabilities.trust", { alias: "fake", digest: found.digest, trust: true });
  const ready = server(await until(snapshot, (s) => server(s)?.health === "ready", "the trusted server to connect"));
  assert.equal(ready.trust, "trusted");
  assert.equal(ready.counts.tools, 1);
  const tool = await fakeTool();
  assert.equal(tool.origin, "upstream");
  assert.equal(tool.visible, true);

  await request("capabilities.session.set", { alias: "fake", disabled: true });
  await until(snapshot, (s) => server(s)?.sessionDisabled === true && server(s).health !== "ready", "the session disable");
  await request("capabilities.session.set", { alias: "fake", disabled: false });
  await until(snapshot, (s) => server(s)?.sessionDisabled === false && server(s).health === "ready", "the server again");

  const config = vscode.workspace.getConfiguration("codemcp");
  await config.update("capabilities.enabled", false, vscode.ConfigurationTarget.Global);
  await until(snapshot, (s) => s?.servers?.length === 0, "the switch to drop every server");
  assert.equal(await fakeTool(), undefined);
  await config.update("capabilities.enabled", undefined, vscode.ConfigurationTarget.Global);
  // Trust is kept across the switch.
  await until(snapshot, (s) => server(s)?.trust === "trusted", "the server after switching on");

  record("capabilities")({ gatewayPid: status.link.pid });
};
