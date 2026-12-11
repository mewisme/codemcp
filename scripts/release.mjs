// Writes the release-candidate manifest next to the VSIX files: SHA256SUMS.txt, SBOM.cdx.json (CycloneDX 1.5) and
// release-manifest.json. Nothing is published, signed or uploaded. Run after `scripts/package.mjs` for each target and
// after `scripts/verify-vsix.mjs`.
// usage: node scripts/release.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist-vsix");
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

// SBOM: Rust crates that end up in the shipped binaries (normal dependency closure of the gateway and the native module)
const meta = JSON.parse(sh("cargo", ["metadata", "--format-version", "1", "--locked"]));
const byId = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const seen = new Set();
const stack = meta.packages.filter((p) => ["codemcp-gateway", "codemcp-native-workspace"].includes(p.name)).map((p) => p.id);
while (stack.length) {
  const id = stack.pop();
  if (seen.has(id)) continue;
  seen.add(id);
  for (const d of nodes.get(id)?.deps ?? []) if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
}
const rust = [...seen].map((id) => byId.get(id)).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const components = rust.map((p) => ({
  type: "library", name: p.name, version: p.version, purl: `pkg:cargo/${p.name}@${p.version}`,
  ...(p.license ? { licenses: [{ expression: p.license }] } : {}),
  ...(p.source ? { scope: "required" } : { scope: "required", properties: [{ name: "codemcp:first-party", value: "true" }] }),
}));
for (const f of files) components.push({ type: "file", name: f.file, hashes: [{ alg: "SHA-256", content: f.sha256 }] });
writeFileSync(join(out, "SBOM.cdx.json"), JSON.stringify({
  bomFormat: "CycloneDX", specVersion: "1.5", version: 1,
  metadata: { component: { type: "application", name: "codemcp", version: pkg.version }, tools: [{ name: "scripts/release.mjs" }] },
  components,
  notes: "JavaScript is bundled with esbuild from first-party sources only (no third-party runtime npm packages). No external tunnel binary or browser is bundled: the gateway connects to Cloudflare itself.",
}, null, 2));

writeFileSync(join(out, "release-manifest.json"), JSON.stringify({
  version: pkg.version, tag: releaseTag, candidate: releaseTag ? null : "internal-candidate.1", commit,
  // This file is built BEFORE uploading anywhere. Never claim publication based on a CI intention.
  publicationState: "pre-publish", dirtyWorktree: dirty, publishedTo: [], signed: false,
  engines: JSON.parse(readFileSync(join(root, "extensions/codemcp/package.json"), "utf8")).engines,
  artifacts: files, rustCrates: rust.length,
}, null, 2));
console.log(`wrote SHA256SUMS.txt, SBOM.cdx.json (${rust.length} Rust crates) and release-manifest.json for ${files.length} files; dirty worktree: ${dirty}`);
