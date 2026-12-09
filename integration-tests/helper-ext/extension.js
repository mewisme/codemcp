"use strict";
// Test-only extension used to drive the real product from an ALREADY RUNNING editor session (e.g. a Remote-WSL
// window in the user's logged-in Cursor), where an extension-tests path is not available. It consumes a one-shot
// trigger file, runs the same suite as the automated host tests and writes `<out>.result`.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vscode = require("vscode");

exports.activate = () => {
  const trigger = path.join(os.tmpdir(), "codemcp-it-trigger.json");
  if (!fs.existsSync(trigger)) return;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(trigger, "utf8")); fs.unlinkSync(trigger); } catch { return; }
  process.env.CODEMCP_TEST_OUT = cfg.out;
  Object.assign(process.env, cfg.env ?? {});
  setTimeout(async () => {
    let result;
    try {
      const hostDir = fs.existsSync(path.join(__dirname, "host")) ? path.join(__dirname, "host") : path.join(__dirname, "..", "host");
      await require(path.join(hostDir, cfg.suite ?? "suite-both.cjs")).run();
      result = { ok: true };
    } catch (e) {
      result = { ok: false, error: String(e && e.message || e).slice(0, 2000) };
    }
    fs.writeFileSync(cfg.out + ".result", JSON.stringify(result));
    if (cfg.close) await vscode.commands.executeCommand("workbench.action.closeWindow");
  }, 1500);
};
