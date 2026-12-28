// Packages the platform-specific VSIX for the host (or a named target) into dist-vsix/: exactly one extension and one
// file per target. The stage contains ONLY artifacts for its target (gateway binary and native module), so a VSIX never
// ships another platform's binaries.
// usage: node scripts/package.mjs [--target win32-x64|linux-x64|...]   (artifacts must already be built)
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledComponents, cargoPackages, digest, licenceNotices, publicPackage } from "./components.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
const target = arg("--target") ?? `${process.platform}-${process.arch}`;
const [plat, arch] = target.split("-");
const out = join(root, "dist-vsix");
mkdirSync(out, { recursive: true });
const exe = plat === "win32" ? ".exe" : "";

const specs = [{ name: "codemcp", keep: [["bin", `codemcp-gateway${exe}`], ["native", `${plat}-${arch}.node`], ["native", `${plat}-${arch}.node.sha256`]] }];
const results = [];
for (const s of specs) {
  const src = join(root, "extensions", s.name);
  const stage = join(out, `stage-${s.name}-${target}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  for (const f of ["package.json", "README.md"]) cpSync(join(src, f), join(stage, f));
  // Translations: manifest strings (package.nls*.json); the runtime messages (l10n/{en,vi}.json) are bundled into dist/extension.js and the pages.
  for (const f of readdirSync(src).filter((f) => /^package\.nls(\.[\w-]+)?\.json$/.test(f))) cpSync(join(src, f), join(stage, f));
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));
  cpSync(join(root, "THIRD_PARTY_NOTICES.md"), join(stage, "THIRD_PARTY_NOTICES.md"));
  cpSync(join(root, "CHANGELOG.md"), join(stage, "CHANGELOG.md"));
  cpSync(join(src, "dist", "extension.js"), join(stage, "dist", "extension.js"));
  if (!existsSync(join(src, "dist", "app", "control-center.js"))) throw new Error("no Webview build; run the bundle (pnpm build:ts) first");
  cpSync(join(src, "dist", "app"), join(stage, "dist", "app"), { recursive: true });
  cpSync(join(src, "dist", "eval"), join(stage, "dist", "eval"), { recursive: true });
  if (existsSync(join(src, "media"))) cpSync(join(src, "media"), join(stage, "media"), { recursive: true });
  for (const [dir, file] of s.keep) {
    const from = join(src, dir, file);
    if (!existsSync(from)) throw new Error(`missing ${dir}/${file} for ${target}; build it first`);
    mkdirSync(join(stage, dir), { recursive: true });
    cpSync(from, join(stage, dir, file));
  }
  // What the package is made of, and the licences that come with it (scripts/components.mjs).
  const crates = cargoPackages(target);
  const components = bundledComponents(src);
  for (const [file, packages] of [[`bin/codemcp-gateway${exe}`, crates.gateway], [`native/${plat}-${arch}.node`, crates.native]]) components[`extension/${file}`] = { sha256: digest(readFileSync(join(stage, file))), packages };
  writeFileSync(join(stage, "THIRD_PARTY_LICENSES.txt"), licenceNotices(Object.values(components).flatMap((c) => c.packages)));
  writeFileSync(join(stage, "dist", "components.json"), JSON.stringify(Object.fromEntries(Object.entries(components).map(([file, c]) => [file, { sha256: c.sha256, packages: c.packages.map(publicPackage) }]))));
  // pnpm "workspace:*" specifiers must not leak into the published manifest (bundled, so no runtime deps)
  const pkg = JSON.parse(readFileSync(join(stage, "package.json"), "utf8"));
  delete pkg.dependencies; delete pkg.scripts; delete pkg.private;
  writeFileSync(join(stage, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  const vsix = join(out, `codemcp-${pkg.version}-${target}.vsix`);
  execFileSync(process.execPath, [join(root, "node_modules/@vscode/vsce/vsce"), "package", "--target", target, "--no-dependencies", "--allow-missing-repository", "-o", vsix], { cwd: stage, stdio: "inherit" });
  results.push(vsix);
}

// Leak scan: no developer paths, no source maps, no secrets-looking files inside the packages.
let bad = 0;
for (const v of results) {
  const listing = execFileSync(process.execPath, [join(root, "node_modules/@vscode/vsce/vsce"), "ls", "--tree"], { cwd: join(out, `stage-codemcp-${target}`), encoding: "utf8" });
  if (/\.map\b|\.env|secret|\.pem/i.test(listing)) { console.error(`unexpected file in ${v}`); bad++; }
}
const needles = [root.replace(/\\/g, "/"), root, process.env.USERPROFILE ?? "\0", process.env.HOME ?? "\0"].filter((n) => n.length > 3);
for (const s of specs) {
  for (const f of [join("dist", "extension.js"), join("dist", "eval", "bun-worker.js")]) {
    const js = readFileSync(join(out, `stage-${s.name}-${target}`, f), "utf8");
    for (const n of needles) if (js.includes(n)) { console.error(`developer path leaked in ${s.name} ${f}`); bad++; }
  }
}
for (const v of results) {
  const sum = createHash("sha256").update(readFileSync(v)).digest("hex");
  console.log(`${sum}  ${v.split(/[\\/]/).pop()}  ${statSync(v).size} bytes`);
}
writeFileSync(join(out, `SHA256SUMS-${target}.txt`), results.map((v) => `${createHash("sha256").update(readFileSync(v)).digest("hex")}  ${v.split(/[\\/]/).pop()}\n`).join(""));
for (const d of readdirSync(out)) if (d.startsWith("stage-")) rmSync(join(out, d), { recursive: true, force: true });
process.exit(bad ? 1 : 0);
