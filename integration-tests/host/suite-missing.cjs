"use strict";
// Only the UI companion is loaded: the status must say so, without hanging or pretending to be connected.
const { assert, vscode, waitForStatus, record } = require("./common.cjs");

exports.run = async function run() {
  const ui = vscode.extensions.getExtension("mewisme.codemcp-ui");
  assert.ok(ui);
  await ui.activate();
  assert.equal(vscode.extensions.getExtension("mewisme.codemcp-workspace"), undefined, "scenario precondition");
  const s = await waitForStatus((x) => x.companion.state !== "connecting", 60000, "companion verdict");
  assert.equal(s.companion.state, "missing", JSON.stringify(s.companion));
  assert.match(s.companion.reason, /not installed|did not activate/);
  // the gateway is independent of the companion and still runs
  const g = await waitForStatus((x) => x.gateway.state !== "starting", 20000, "gateway");
  assert.equal(g.gateway.state, "ready");
  await assert.rejects(() => vscode.commands.executeCommand("_codemcp.bridgeCall", "ping"), /not connected|TransportUnavailable/i);
  record("missing")({ gatewayPid: g.gateway.pid });
};
