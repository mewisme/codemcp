// Single version for the extension, the protocol package, the Rust workspace, the lock files and the native module.
// usage: node scripts/sync-versions.mjs --check | --set <x.y.z>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jsonFiles = ["package.json", "packages/protocol/package.json", "extensions/codemcp/package.json", "integration-tests/package.json"];
const cargo = join(root, "Cargo.toml");
/** Name and version of the first-party crates in Cargo.lock, whatever the line endings of the checkout. */
const LOCKED = /(\[\[package\]\]\r?\nname = "(codemcp[-_a-z0-9]*)"\r?\nversion = ")([^"]+)(")/g;
const lockText = () => {
  const text = readFileSync(join(root, "Cargo.lock"), "utf8");
  if (text.search(LOCKED) < 0) throw new Error("Cargo.lock has no first-party crate: its format is not the expected one");
  return text;
};
const cargoVersion = () => /\[workspace\.package\][\s\S]*?\nversion = "([^"]+)"/.exec(readFileSync(cargo, "utf8"))?.[1];

const mode = process.argv[2];
if (mode === "--set") {
  const v = process.argv[3];
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(v ?? "")) throw new Error("usage: --set <semver>");
  const lock = lockText();
  for (const f of jsonFiles) {
    const p = join(root, f);
    const j = JSON.parse(readFileSync(p, "utf8"));
    j.version = v;
    writeFileSync(p, `${JSON.stringify(j, null, 2)}\n`);
  }
  // Cargo.lock follows the workspace version of first-party crates.
  writeFileSync(join(root, "Cargo.lock"), lock.replace(LOCKED, `$1${v}$4`));
  writeFileSync(cargo, readFileSync(cargo, "utf8").replace(/(\[workspace\.package\][\s\S]*?\nversion = ")[^"]+(")/, `$1${v}$2`));
  console.log(`set ${v}`);
} else if (mode === "--check") {
  const versions = new Map(jsonFiles.map((f) => [f, JSON.parse(readFileSync(join(root, f), "utf8")).version]));
  versions.set("Cargo.toml", cargoVersion());
  // First-party crates in Cargo.lock must carry the same version.
  for (const m of lockText().matchAll(LOCKED)) versions.set(`Cargo.lock:${m[2]}`, m[3]);
  // One extension: the manifest must stay the single CodeMCP extension (no pack, no second extension in the repository).
  const manifest = JSON.parse(readFileSync(join(root, "extensions/codemcp/package.json"), "utf8"));
  if (manifest.name !== "codemcp" || manifest.extensionPack || manifest.extensionDependencies) { console.error("extensions/codemcp must be the single extension without a pack or dependencies"); process.exit(1); }
  if (readdirSync(join(root, "extensions")).filter((d) => existsSync(join(root, "extensions", d, "package.json"))).length !== 1) { console.error("exactly one extension manifest is allowed under extensions/"); process.exit(1); }
  const distinct = new Set(versions.values());
  for (const [f, v] of versions) console.log(`${v}\t${f}`);
  if (distinct.size !== 1) {
    console.error("version skew between components");
    process.exit(1);
  }
} else {
  throw new Error("usage: sync-versions.mjs --check | --set <semver>");
}
