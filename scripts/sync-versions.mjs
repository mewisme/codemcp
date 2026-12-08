// Single version for both extensions, the protocol package, the Rust workspace and the native module.
// usage: node scripts/sync-versions.mjs --check | --set <x.y.z>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jsonFiles = ["package.json", "packages/protocol/package.json", "extensions/ui/package.json", "extensions/workspace/package.json", "integration-tests/package.json"];
const cargo = join(root, "Cargo.toml");
const cargoVersion = () => /\[workspace\.package\][\s\S]*?\nversion = "([^"]+)"/.exec(readFileSync(cargo, "utf8"))?.[1];

const mode = process.argv[2];
if (mode === "--set") {
  const v = process.argv[3];
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(v ?? "")) throw new Error("usage: --set <semver>");
  for (const f of jsonFiles) {
    const p = join(root, f);
    const j = JSON.parse(readFileSync(p, "utf8"));
    j.version = v;
    writeFileSync(p, `${JSON.stringify(j, null, 2)}\n`);
  }
  writeFileSync(cargo, readFileSync(cargo, "utf8").replace(/(\[workspace\.package\][\s\S]*?\nversion = ")[^"]+(")/, `$1${v}$2`));
  console.log(`set ${v}`);
} else if (mode === "--check") {
  const versions = new Map(jsonFiles.map((f) => [f, JSON.parse(readFileSync(join(root, f), "utf8")).version]));
  versions.set("Cargo.toml", cargoVersion());
  const distinct = new Set(versions.values());
  for (const [f, v] of versions) console.log(`${v}\t${f}`);
  if (distinct.size !== 1) {
    console.error("version skew between components");
    process.exit(1);
  }
} else {
  throw new Error("usage: sync-versions.mjs --check | --set <semver>");
}
