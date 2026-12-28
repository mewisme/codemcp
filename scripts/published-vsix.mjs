// Which VSIX files of a release a registry still lacks. A published file counts only when its bytes are the ones of this
// release (SHA256SUMS.txt), so a publish job can be run again after it stopped half-way. Reads public downloads, no credentials.
// usage: node scripts/published-vsix.mjs <microsoft|open-vsx> <bundle dir>   prints the files to publish, one per line
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DOWNLOAD = {
  microsoft: (version, target) => `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/mewisme/vsextensions/codemcp/${version}/vspackage?targetPlatform=${target}`,
  "open-vsx": (version, target) => `https://open-vsx.org/api/mewisme/codemcp/${target}/${version}/file/mewisme.codemcp-${version}@${target}.vsix`,
};

/** The VSIX files of a SHA256SUMS.txt. */
export function vsixSums(text) {
  const files = [...text.matchAll(/^([0-9a-f]{64}) [ *](codemcp-(\d+\.\d+\.\d+)-([a-z0-9]+-[a-z0-9]+)\.vsix)\r?$/gm)].map(([, sha256, name, version, target]) => ({ sha256, name, version, target }));
  if (files.length === 0) throw new Error("SHA256SUMS.txt lists no VSIX file");
  return files;
}

/** The files of `files` that `registry` does not have. Throws when it has other bytes under the same version, or gives no clear answer. */
export async function missingFiles(registry, files, fetch = globalThis.fetch) {
  const url = DOWNLOAD[registry];
  if (!url) throw new Error(`unknown registry ${registry}`);
  const missing = [];
  for (const f of files) {
    const r = await fetch(url(f.version, f.target), { signal: AbortSignal.timeout(300_000) });
    if (r.status === 404) {
      missing.push(f);
      continue;
    }
    if (!r.ok) throw new Error(`${registry} answered HTTP ${r.status} for ${f.name}`);
    const published = createHash("sha256").update(Buffer.from(await r.arrayBuffer())).digest("hex");
    if (published !== f.sha256) throw new Error(`${registry} has another ${f.name}: published ${published}, this release ${f.sha256}`);
  }
  return missing;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [registry, dir] = process.argv.slice(2);
  if (!DOWNLOAD[registry] || !dir) throw new Error("usage: published-vsix.mjs <microsoft|open-vsx> <bundle dir>");
  const files = vsixSums(readFileSync(join(dir, "SHA256SUMS.txt"), "utf8"));
  const missing = await missingFiles(registry, files);
  for (const f of files) console.error(`${f.name}: ${missing.includes(f) ? "not published yet" : "already published, same SHA-256"}`);
  for (const f of missing) console.log(join(dir, f.name));
}
