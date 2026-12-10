// Bundles the extension with esbuild. The component version comes from the extension's own package.json so a
// build can never disagree with its manifest (runtime compares it with the gateway and the native module).
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "extensions", "codemcp");
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
await build({
  entryPoints: [join(dir, "src", "extension.ts")],
  outfile: join(dir, "dist", "extension.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: false,
  minify: false,
  legalComments: "none",
  define: { __COMPONENT_VERSION__: JSON.stringify(pkg.version) },
  logLevel: "info",
});

// The Control Center page: a browser bundle (no Node, no network) plus the editor's icon font, both loaded from the extension itself.
await build({
  entryPoints: [join(dir, "webview", "control-center.ts")],
  outfile: join(dir, "dist", "webview", "control-center.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "info",
});
// The approval detail page: three buttons and Escape, nothing else.
await build({
  entryPoints: [join(dir, "webview", "approval-detail.ts")],
  outfile: join(dir, "dist", "webview", "approval-detail.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "info",
});
// The Eval worker for the Bun backend: a single script the managed Bun runs (`<bun> dist/eval/bun-worker.js`). It is shipped as
// source text only; no Bun binary is ever part of the package.
await build({
  entryPoints: [join(dir, "src", "workspace", "eval", "bun", "worker.ts")],
  outfile: join(dir, "dist", "eval", "bun-worker.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "info",
});
// The Python Eval kernel is a plain standard-library script run by the user's interpreter: it ships as a file, not as bundled code.
mkdirSync(join(dir, "dist", "eval", "python"), { recursive: true });
cpSync(join(dir, "src", "workspace", "eval", "python", "runner.py"), join(dir, "dist", "eval", "python", "runner.py"));
const codicons = join(root, "node_modules", "@vscode", "codicons");
mkdirSync(join(dir, "media", "codicons"), { recursive: true });
for (const f of ["dist/codicon.css", "dist/codicon.ttf", "LICENSE"]) cpSync(join(codicons, f), join(dir, "media", "codicons", f.split("/").pop()));
