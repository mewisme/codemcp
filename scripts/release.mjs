// Writes the release-candidate manifest next to the VSIX files: SHA256SUMS.txt, SBOM.cdx.json (CycloneDX 1.5) and
// release-manifest.json. Nothing is published, signed or uploaded. Run after `scripts/package.mjs` for each target and
// after `scripts/verify-vsix.mjs`.
// usage: node scripts/release.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readComponents, sbomComponents } from "./components.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist-vsix");
const JSZip = createRequire(join(root, "package.json"))("jszip");
const sh = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim();
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// The VSC suffix is ONLY for the Git tag/Release; it never changes the VSIX version.
const releaseTag = process.env.CODEMCP_RELEASE_TAG ?? null;
if (releaseTag !== null && releaseTag !== `v${pkg.version}-vsc`) throw new Error(`unexpected release tag ${releaseTag} for version ${pkg.version}`);
const commit = sh("git", ["rev-parse", "HEAD"]);
const dirty = sh("git", ["status", "--porcelain"]) !== "";

const vsix = readdirSync(out).filter((f) => f.endsWith(".vsix")).sort();
const files = vsix.map((f) => ({ file: f, sha256: createHash("sha256").update(readFileSync(join(out, f))).digest("hex"), bytes: statSync(join(out, f)).size }));
writeFileSync(join(out, "SHA256SUMS.txt"), files.map((f) => `${f.sha256}  ${f.file}\n`).join(""));

// SBOM: the npm packages and crates each package says its bundles and binaries were made from (scripts/components.mjs).
const lists = [];
for (const f of vsix) {
  const list = await readComponents(await JSZip.loadAsync(readFileSync(join(out, f))));
  if (!list) throw new Error(`${f} lists no components; package it again`);
  lists.push(list);
}
const libraries = sbomComponents(lists);
const count = (type) => libraries.filter((c) => c.purl.startsWith(`pkg:${type}/`)).length;
writeFileSync(join(out, "SBOM.cdx.json"), JSON.stringify({
  bomFormat: "CycloneDX", specVersion: "1.5", version: 1,
  metadata: { component: { type: "application", name: "codemcp", version: pkg.version }, tools: [{ name: "scripts/release.mjs" }] },
  components: [...libraries, ...files.map((f) => ({ type: "file", name: f.file, hashes: [{ alg: "SHA-256", content: f.sha256 }] }))],
}, null, 2));

writeFileSync(join(out, "release-manifest.json"), JSON.stringify({
  version: pkg.version, tag: releaseTag, candidate: releaseTag ? null : "internal-candidate.1", commit,
  // This file is built BEFORE uploading anywhere. Never claim publication based on a CI intention.
  publicationState: "pre-publish", dirtyWorktree: dirty, publishedTo: [], signed: false,
  engines: JSON.parse(readFileSync(join(root, "extensions/codemcp/package.json"), "utf8")).engines,
  artifacts: files, rustCrates: count("cargo"), npmPackages: count("npm"),
}, null, 2));
console.log(`wrote SHA256SUMS.txt, SBOM.cdx.json (${count("cargo")} Rust crates, ${count("npm")} npm packages) and release-manifest.json for ${files.length} files; dirty worktree: ${dirty}`);
