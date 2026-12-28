// Print notes for the tagged version, refusing to publish an unreleased changelog entry.
// Usage: node scripts/release-notes.mjs 0.1.0 > release-notes.md
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const version = process.argv[2];
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? "")) {
  throw new Error("Expected a three-part numeric extension version");
}
// The extension tells users what changed from this file; a release without it says nothing.
if (!existsSync(resolve(root, "extensions/codemcp/releases", `${version}.json`))) throw new Error(`extensions/codemcp/releases/${version}.json is missing`);
const log = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
const start = new RegExp(`^## ${version.replace(/\./g, "\\.")}\\b[^\\n]*$`, "m").exec(log);
if (!start) throw new Error(`CHANGELOG.md does not contain ## ${version}`);
if (/unreleased/i.test(start[0])) throw new Error(`CHANGELOG ${version} is still marked unreleased`);
const bodyStart = start.index + start[0].length;
const tail = log.slice(bodyStart);
const next = /^## /m.exec(tail);
const notes = (next ? tail.slice(0, next.index) : tail).trim();
if (!notes) throw new Error(`CHANGELOG ${version} entry is empty`);
process.stdout.write(`# CodeMCP for VS Code v${version}\n\n${notes}\n\nSupported builds: Windows x64 and Linux x64 and arm64. The macOS arm64 (Apple silicon) and x64 (Intel) packages are added when their builds finish. Microsoft Visual Studio Code only.\n`);
