// The architecture excludes some things on purpose. These are source-level tripwires: if one of them ever appears,
// the change has to say so in an ADR first. Docs and ADRs are not scanned (they must be able to name what is excluded).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// Build output is skipped by its full path: a source folder may be called `bin` or `native` too.
const BUILT = new Set(["bin", "native"].map((d) => join(root, "extensions/codemcp", d)));

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (BUILT.has(p) || ["node_modules", "target", "dist", "dist-types", ".git", ".vscode-test"].includes(name)) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(rs|tsx?|mts|cjs|mjs|js|json|toml)$/.test(name) && name !== "exclusions.test.ts") out.push(p);
  }
  return out;
}

const sources = [...walk(join(root, "crates")), ...walk(join(root, "extensions")), ...walk(join(root, "scripts")), ...walk(join(root, "packages")), ...walk(join(root, "integration-tests")), join(root, "package.json")]
  .filter((p) => !/scripts[\\/]verify-vsix\.mjs$/.test(p)); // the packaging check names the excluded things on purpose: it fails on them
const rel = (p: string): string => relative(root, p).replace(/\\/g, "/");
const grep = (re: RegExp): string[] => sources.filter((p) => re.test(readFileSync(p, "utf8"))).map(rel);

describe("excluded designs stay excluded", () => {
  it("scans webview components, plain scripts and source folders named native, and no build output", () => {
    const scanned = sources.map(rel);
    expect(scanned).toEqual(expect.arrayContaining(["extensions/codemcp/src/webview/approval/DecisionPage.tsx", "crates/shell-vfs/src/native/mod.rs", "integration-tests/helper-ext/extension.js"]));
    expect(scanned.filter((p) => /^extensions\/codemcp\/(bin|native|dist)\//.test(p))).toEqual([]);
  });
  it("has no embedded Chromium screencast or Webview browser renderer", () => {
    // The Camoufox runtime streams the frames of a headless tab to the viewer tab over its Juggler pipe (crates/camoufox/src/screencast.rs and the
    // viewer built on it); that is the one screencast there is. A DevTools (Chromium) screencast, or a Webview that renders a browser, stays excluded.
    const camoufoxViewer = /crates[\\/](camoufox[\\/]src[\\/]|browser[\\/]src[\\/]viewer\.rs)/;
    expect(grep(/startScreencast|screencastFrame|Page\.screencast|createWebviewPanel\([^)]*(browser|chromium)/i).filter((p) => !camoufoxViewer.test(p))).toEqual([]);
  });

  it("downloads no browser runtime and bundles none", () => {
    expect(grep(/chrome-for-testing|googlechromelabs|storage\.googleapis\.com\/chrome|playwright\.azureedge|@puppeteer\/browsers|puppeteer-core|playwright-core|chromium-bidi/i)).toEqual([]);
  });

  it("starts no agent CLI: no codex or claude program is ever spawned, and the settings and tools that named one are gone", () => {
    expect(grep(/(?:Command::new|spawn|spawnSync|execFile|execFileSync)\s*\(\s*["'`](?:codex|claude)["'`]|codex exec|claude -p|fake-codex|codexPath|CODEMCP_REAL_CODEX/)).toEqual([]);
  });

  it("registers no second CodeMCP extension and no extension pack", () => {
    const m = JSON.parse(readFileSync(join(root, "extensions/codemcp/package.json"), "utf8")) as Record<string, unknown>;
    expect(m["name"]).toBe("codemcp");
    expect(m["extensionPack"]).toBeUndefined();
    expect(m["extensionDependencies"]).toBeUndefined();
    expect(m["extensionKind"]).toEqual(["workspace", "ui"]);
    expect(readdirSync(join(root, "extensions"))).toEqual(["codemcp"]);
  });

  it("targets Microsoft Visual Studio Code only: no code, test or script names another editor or reads the editor's brand", () => {
    expect(grep(/windsurf|vscodium|codium\b|code[ -]oss|cursor-server|Cursor\.exe|programs[\\/]cursor|["'`]cursor\.[a-z]+\./i)).toEqual([]);
    // The release publishes to Open VSX with a locked program: only the root manifest, the script that
    // checks what is published and the test of that rule name it.
    expect(grep(/open-?vsx|\bovsx\b/i).filter((p) => !["package.json", "scripts/published-vsix.mjs", "integration-tests/test/packaging.test.ts"].includes(p))).toEqual([]);
    // The application name may be shown as a fact (Diagnostics, the window list); nothing may branch on it.
    expect(grep(/appName\s*(===|!==|==|!=)|appName\s*\.\s*(includes|match|startsWith|endsWith|toLowerCase|test)|\.test\(\s*[\w.]*appName/)).toEqual([]);
  });

  it("requires VS Code 1.82 or newer, needs no proposed API and reads no private editor API", () => {
    const m = JSON.parse(readFileSync(join(root, "extensions/codemcp/package.json"), "utf8")) as { engines: { vscode: string }; enabledApiProposals?: unknown };
    expect(m.engines.vscode).toBe("^1.82.0");
    expect(m.enabledApiProposals).toBeUndefined();
    expect(grep(/openBrowserTab|enabledApiProposals|webContents|--enable-proposed-api/)).toEqual([]);
  });
});
