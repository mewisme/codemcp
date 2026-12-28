// Validates the COMPLETE multi-platform VSIX set before any marketplace upload.
// Usage: node scripts/verify-release-set.mjs [directory] [targets...] (default: every released target)
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { readComponents, sbomProblems } from "./components.mjs";

const require = createRequire(import.meta.url);
const JSZip = require("jszip");
const root = resolve(import.meta.dirname, "..");
const dir = resolve(process.argv[2] ?? join(root, "dist-vsix"));
const targets = process.argv.slice(3).length ? process.argv.slice(3) : ["win32-x64", "linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const extension = JSON.parse(readFileSync(join(root, "extensions", "codemcp", "package.json"), "utf8"));
if (version !== extension.version) throw new Error("Root and extension versions differ");
if (new Set(targets).size !== targets.length || targets.some((t) => !/^(win32|linux|darwin)-(x64|arm64)$/.test(t))) {
  throw new Error("Invalid or duplicate target in expected release set");
}
const expected = targets.map((t) => `codemcp-${version}-${t}.vsix`);
const actual = readdirSync(dir).filter((n) => n.endsWith(".vsix")).sort();
if (JSON.stringify([...expected].sort()) !== JSON.stringify(actual)) {
  throw new Error(`Release package set mismatch: expected ${expected.sort()}, got ${actual}`);
}
const sumsPath = join(dir, "SHA256SUMS.txt");
const sums = new Map();
if (existsSync(sumsPath)) {
  for (const line of readFileSync(sumsPath, "utf8").trim().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}([^/\\]+\.vsix)$/.exec(line);
    if (!match || sums.has(match[2])) throw new Error("Invalid or duplicate SHA256SUMS entry");
    sums.set(match[2], match[1]);
  }
  if (sums.size !== expected.length) throw new Error("Aggregate checksum inventory does not match release targets");
}
const lists = [];
for (const target of targets) {
  const filename = `codemcp-${version}-${target}.vsix`;
  const buf = readFileSync(join(dir, filename));
  if (sums.size && sums.get(filename) !== createHash("sha256").update(buf).digest("hex")) {
    throw new Error(`${filename}: checksum mismatch`);
  }
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  const manifestEntry = zip.file("extension.vsixmanifest");
  const packageEntry = zip.file("extension/package.json");
  if (!manifestEntry || !packageEntry) throw new Error(`${filename}: missing VSIX or extension manifest`);
  const manifest = await manifestEntry.async("string");
  const pkg = JSON.parse(await packageEntry.async("string"));
  if (pkg.publisher !== "mewisme" || pkg.name !== "codemcp" || pkg.version !== version) {
    throw new Error(`${filename}: wrong publisher, name or version`);
  }
  const identity = manifest.match(/<Identity\b([^>]*)\/>/);
  if (!identity) throw new Error(`${filename}: missing VSIX Identity`);
  const attr = (name) => identity[1].match(new RegExp(`\\b${name}="([^"]+)"`))?.[1];
  if (attr("Id") !== "codemcp" || attr("Publisher") !== "mewisme" || attr("Version") !== version || attr("TargetPlatform") !== target) {
    throw new Error(`${filename}: VSIX metadata disagrees with filename or package.json`);
  }
  const list = await readComponents(zip);
  if (!list) throw new Error(`${filename}: no component list`);
  lists.push(list);
  const [platform, arch] = target.split("-");
  const executable = `extension/bin/codemcp-gateway${platform === "win32" ? ".exe" : ""}`;
  const native = `extension/native/${platform}-${arch}.node`;
  const natives = names.filter((n) => /^extension\/native\/.*\.node$/.test(n));
  if (JSON.stringify(natives) !== JSON.stringify([native])) {
    throw new Error(`${filename}: wrong native module set ${natives}`);
  }
  if (!names.includes(executable) || !names.includes(`${native}.sha256`)) {
    throw new Error(`${filename}: required gateway or native integrity record absent`);
  }
  console.log(`OK ${filename} (${buf.byteLength} bytes, ${names.length} entries)`);
}
const sbomPath = join(dir, "SBOM.cdx.json");
if (existsSync(sbomPath)) {
  const missing = sbomProblems(JSON.parse(readFileSync(sbomPath, "utf8")), lists);
  if (missing.length) throw new Error(missing.join("; "));
}
console.log(`release set verified: ${targets.join(", ")}`);
