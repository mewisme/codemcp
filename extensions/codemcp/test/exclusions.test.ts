// The architecture excludes some things on purpose. These are source-level tripwires: if one of them ever appears,
// the change has to say so in an ADR first. Docs and ADRs are not scanned (they must be able to name what is excluded).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "target", "dist", "bin", "native", ".git", ".vscode-test", "dist-vsix", ".local"].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(rs|ts|cjs|mjs|json|toml)$/.test(name) && !/(^|[\\/])(exclusions\.test\.ts|pnpm-lock\.yaml)$/.test(p)) out.push(p);
  }
  return out;
}

const sources = [...walk(join(root, "crates")), ...walk(join(root, "extensions")), ...walk(join(root, "scripts")), ...walk(join(root, "packages")), ...walk(join(root, "integration-tests")), join(root, "package.json")]
  .filter((p) => !/(crates[\\/]agents[\\/]tests[\\/]conversation\.rs|extensions[\\/]codemcp[\\/]test[\\/]agents\.test\.ts|scripts[\\/]verify-vsix\.mjs)$/.test(p)); // these name the excluded things on purpose: one scans for them, one plants decoys, one is the packaging check that fails on them
const grep = (re: RegExp): string[] => sources.filter((p) => re.test(readFileSync(p, "utf8"))).map((p) => relative(root, p).replace(/\\/g, "/"));

describe("excluded designs stay excluded", () => {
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

  it("makes no direct call to a model API from the agent engine", () => {
    const engine = sources.filter((p) => /crates[\\/]agents[\\/]src[\\/](backend|engine|lib)\.rs$/.test(p));
    expect(engine.length).toBeGreaterThan(0);
    for (const p of engine) expect(readFileSync(p, "utf8"), p).not.toMatch(/api\.openai\.com|api\.anthropic\.com|reqwest|hyper_util|Command::new/);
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
    expect(grep(/windsurf|vscodium|codium\b|code[ -]oss|cursor-server|Cursor\.exe|programs[\\/]cursor|["'`]cursor\.[a-z]+\.|open-?vsx|\bovsx\b/i)).toEqual([]);
    // The application name may be shown as a fact (Diagnostics, the window list); nothing may branch on it.
    expect(grep(/appName\s*(===|!==|==|!=)|appName\s*\.\s*(includes|match|startsWith|endsWith|toLowerCase|test)|\.test\(\s*[\w.]*appName/)).toEqual([]);
  });

  it("requires VS Code 1.147 or newer, needs no proposed API and reads no private editor API", () => {
    const m = JSON.parse(readFileSync(join(root, "extensions/codemcp/package.json"), "utf8")) as { engines: { vscode: string }; enabledApiProposals?: unknown };
    expect(m.engines.vscode).toBe("^1.147.0");
    expect(m.enabledApiProposals).toBeUndefined();
    expect(grep(/openBrowserTab|enabledApiProposals|webContents|--enable-proposed-api/)).toEqual([]);
  });
});
