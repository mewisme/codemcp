// Generates one tiny extension per extensionKind preference and records where each one actually activates.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const variants = { a: ["workspace", "ui"], b: ["ui", "workspace"], c: ["ui"], d: ["workspace"] };
for (const [k, kind] of Object.entries(variants)) {
  const d = join(here, "gen", k);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "package.json"), JSON.stringify({ name: `topo-${k}`, publisher: "spike", version: "0.0.1", engines: { vscode: "^1.93.0" }, main: "./extension.js", extensionKind: kind, activationEvents: ["onStartupFinished"], capabilities: { untrustedWorkspaces: { supported: true }, virtualWorkspaces: true } }, null, 2));
  writeFileSync(join(d, "extension.js"), `
const vscode = require("vscode"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
exports.activate = (ctx) => {
  const where = process.platform === "win32" ? "ui-local" : "linux-host";
  const rec = { variant: ${JSON.stringify(k)}, kind: ${JSON.stringify(kind)}, host: where, platform: process.platform, remoteName: vscode.env.remoteName ?? null, extensionKind: vscode.ExtensionKind[ctx.extension.extensionKind], uiKind: vscode.UIKind[vscode.env.uiKind], extPath: ctx.extensionPath.replace(/[A-Za-z]:\\\\Users\\\\[^\\\\]+/, "~").slice(0, 80), appName: vscode.env.appName };
  try { rec.workspaceFs = vscode.workspace.workspaceFolders?.[0]?.uri.scheme; } catch {}
  fs.writeFileSync(path.join(os.tmpdir(), "topo-${k}-" + where + ".json"), JSON.stringify(rec));
};
`);
}
console.log("generated", Object.keys(variants).join(","));
