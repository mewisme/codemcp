"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vscode = require("vscode");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls the hidden status command until `pred(snapshot)` holds or the timeout elapses. */
async function waitForStatus(pred, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await vscode.commands.executeCommand("_codemcp.getStatus");
    if (pred(last)) return last;
    await sleep(250);
  }
  assert.fail(`timed out waiting for ${what}; last status: ${JSON.stringify(last)}`);
}

function record(name) {
  const file = process.env.CODEMCP_TEST_OUT;
  return (data) => { if (file) fs.writeFileSync(file, JSON.stringify({ name, ...data })); };
}

module.exports = { assert, vscode, sleep, waitForStatus, record };
