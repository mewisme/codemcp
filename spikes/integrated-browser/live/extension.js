// Runs the integrated-browser probe inside whichever editor/host loads it, writes the record, then closes the window.
const vscode = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
exports.activate = () => {
  const host = process.platform === "win32" ? "local-win32" : "host-" + process.platform;
  process.env.SPIKE_OUT = path.join(os.tmpdir(), `cm-ib-live-${host}.json`);
  const early = { vscode: vscode.version, appName: vscode.env.appName, remoteName: vscode.env.remoteName ?? null, types: [] };
  for (const ext of vscode.extensions.all) for (const d of (ext.packageJSON?.contributes?.debuggers ?? [])) if (/browser|chrome|edge/i.test(d.type)) early.types.push(d.type);
  fs.writeFileSync(path.join(os.tmpdir(), `cm-ib-early-${host}.json`), JSON.stringify(early));
  setTimeout(async () => {
    const guard = setTimeout(() => { fs.writeFileSync(process.env.SPIKE_OUT, JSON.stringify({ error: "probe did not finish in 40 s (a dialog may be waiting)" })); void vscode.commands.executeCommand("workbench.action.closeWindow"); }, 40000);
    try { await require("./suite.cjs").run(); } catch (e) { fs.writeFileSync(process.env.SPIKE_OUT, JSON.stringify({ error: String(e && e.message || e) })); }
    clearTimeout(guard);
    await vscode.commands.executeCommand("workbench.action.closeWindow");
  }, 6000);
};
