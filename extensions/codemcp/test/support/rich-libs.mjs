/* global process, URL */
// The Python libraries of eval-rich-output.test.ts: pinned in rich-libs.txt, kept in a temporary folder of their own (never in the
// repository or the user's Python). The tests only look for the folder; installing it is a step of its own:
//   node extensions/codemcp/test/support/rich-libs.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const python = process.platform === "win32" ? "python" : "python3";
const pins = fileURLToPath(new URL("./rich-libs.txt", import.meta.url));

/** The folder for this Python and these versions, there or not; throws when Python cannot be asked. */
export function richSite() {
  const version = execFileSync(python, ["-c", "import sys, sysconfig; print('%d.%d-%s' % (*sys.version_info[:2], sysconfig.get_platform()))"], { encoding: "utf8" }).trim();
  const digest = createHash("sha256").update(readFileSync(pins, "utf8").replace(/\r/g, "")).digest("hex").slice(0, 12);
  return join(tmpdir(), `cm-rich-site-${version}-${digest}`);
}

function install() {
  const site = richSite();
  if (existsSync(site)) return site;
  // Renamed only when complete: an interrupted install never looks like a finished one.
  const partial = mkdtempSync(`${site}-partial-`);
  try {
    execFileSync(python, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--no-deps", "--only-binary=:all:", "--target", partial, "-r", pins], { stdio: "inherit" });
    renameSync(partial, site);
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  return site;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.stdout.write(`${install()}\n`);
