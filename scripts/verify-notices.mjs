// Checks the machine-readable upstream inventory: it must parse as YAML, every incorporated entry must name an existing
// crate path and licence file, and the notices file must carry the copyright holders of the licence it reproduces.
// usage: node scripts/verify-notices.mjs
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readText = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const yaml = createRequire(join(root, "package.json"))("yaml");
const doc = readText(join(root, "docs/development/upstream-sources.md"));
const m = /```yaml\n([\s\S]*?)\n```/.exec(doc);
let problems = 0;
const fail = (s) => { problems++; console.error(`FAIL ${s}`); };
if (!m) fail("no yaml block in upstream-sources.md");
else {
  let inv;
  try { inv = yaml.parse(m[1]); } catch (e) { fail(`the inventory is not valid YAML: ${e.message}`); }
  if (inv) {
    if (!Array.isArray(inv.incorporated) || inv.incorporated.length === 0) fail("no incorporated entries");
    for (const e of inv.incorporated ?? []) {
      if (!/^[0-9a-f]{40}$/.test(e.commit ?? "") && !e.release) fail(`${e.upstream}: neither a full commit nor a release`);
      if (!e.codemcp_path || !existsSync(join(root, e.codemcp_path))) fail(`${e.upstream}: codemcp_path ${e.codemcp_path} does not exist`);
      if (!e.license_file || !existsSync(join(root, e.license_file))) fail(`${e.upstream}: license_file ${e.license_file} does not exist`);
      else {
        const text = readText(join(root, e.license_file));
        const mit = text.includes("Permission is hereby granted");
        const apache = text.includes("Apache License") && text.includes("Version 2.0");
        if (!mit && !apache) fail(`${e.license_file} is not a recognised licence text`);
      }
      if (!e.changes) fail(`${e.upstream}: changes are not described`);
      for (const p of Array.isArray(e.paths) ? e.paths : []) if (!String(p).includes(" ") && !existsSync(join(root, String(p).replace(/^crates\//, "crates/")))) fail(`${e.upstream}: path ${p} does not exist in this tree`);
    }
    const notices = readText(join(root, "THIRD_PARTY_NOTICES.md"));
    for (const h of inv.reference_only?.[0]?.copyright ?? []) if (!notices.includes(h)) fail(`THIRD_PARTY_NOTICES.md lacks the copyright holder ${h}`);
  }
}
if (problems) process.exit(1);
console.log("upstream inventory and notices verified");
