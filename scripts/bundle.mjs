// Bundles the extension with esbuild. The component version comes from the extension's own package.json so a
// build can never disagree with its manifest (runtime compares it with the gateway and the native module).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, npmPackages } from "./components.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "extensions", "codemcp");
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
// The commit the bundle is built from, for the About page. A build outside a git checkout reports "unknown".
const git = (args) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
};
const commit = git(["rev-parse", "--short=8", "HEAD"]) ?? "unknown";
const dirty = commit !== "unknown" && (git(["status", "--porcelain", "--untracked-files=no"]) ?? "") !== "";
const builtAt = new Date().toISOString();
const host = await build({
  absWorkingDir: root,
  metafile: true,
  entryPoints: [join(dir, "src", "extension.ts")],
  outfile: join(dir, "dist", "extension.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18.15", // the Node of the oldest supported editor (VS Code 1.82)
  external: ["vscode"],
  sourcemap: false,
  minify: false,
  legalComments: "none",
  define: {
    __COMPONENT_VERSION__: JSON.stringify(pkg.version),
    __BUILD_COMMIT__: JSON.stringify(commit),
    __BUILD_DIRTY__: JSON.stringify(dirty),
    __BUILD_DATE__: JSON.stringify(builtAt),
  },
  logLevel: "info",
});

// The Control Center page: React + Tailwind + shadcn (Radix), built by Vite into dist/app as static, offline assets that the host
// loads through webview.asWebviewUri. esbuild stays the bundler of the Node host and the Bun worker only.
rmSync(join(dir, "dist", "app"), { recursive: true, force: true });
// One Vite build per page (see vite.config.mts): a single script each, no shared chunks.
const pages = ["control-center", "approval-detail", "browser-viewer", "sidebar", "form-editor"];
const modulesOf = (entry) => join(dir, "dist", "modules", `${entry}.json`);
pages.forEach((entry, i) => {
  execFileSync(process.execPath, [join(dir, "node_modules", "vite", "bin", "vite.js"), "build", "--config", "vite.config.mts"], { cwd: dir, stdio: "inherit", env: { ...process.env, CODEMCP_ENTRY: entry, CODEMCP_MODULES: modulesOf(entry), ...(i > 0 ? { CODEMCP_KEEP_OUT: "1" } : {}), VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" } });
});
// The Eval worker for the Bun backend: a single script the managed Bun runs (`<bun> dist/eval/bun-worker.js`). It is shipped as
// source text only; no Bun binary is ever part of the package.
const bunWorker = await build({
  absWorkingDir: root,
  metafile: true,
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
// Which npm packages each bundle was made from, by its path in the VSIX: the licence notices and the SBOM are made from this list.
const inputs = (result) => npmPackages(Object.keys(result.metafile.inputs).map((f) => join(root, f)));
const components = {};
const record = (file, packages) => { components[`extension/dist/${file}`] = { sha256: digest(readFileSync(join(dir, "dist", file))), packages }; };
record("extension.js", inputs(host));
record("eval/bun-worker.js", inputs(bunWorker));
for (const entry of pages) {
  const packages = npmPackages(JSON.parse(readFileSync(modulesOf(entry), "utf8")));
  record(`app/${entry}.js`, packages);
  record(`app/assets/${entry}.css`, packages);
}
writeFileSync(join(dir, "dist", "components.json"), `${JSON.stringify(components, null, 1)}\n`);
// The Python Eval kernel is a plain standard-library script run by the user's interpreter: it ships as a file, not as bundled code.
mkdirSync(join(dir, "dist", "eval", "python"), { recursive: true });
cpSync(join(dir, "src", "workspace", "eval", "python", "runner.py"), join(dir, "dist", "eval", "python", "runner.py"));
// Icons are compiled into the page bundles; a folder left by an earlier build must not be packaged.
rmSync(join(dir, "media", "codicons"), { recursive: true, force: true });
// Branding: assets/branding is the canonical set; only what the manifest and the host load by path ships (media/branding is generated).
rmSync(join(dir, "media", "branding"), { recursive: true, force: true });
mkdirSync(join(dir, "media", "branding"), { recursive: true });
for (const f of ["png/light/codemcp-solid-light-512.png", "svg/native/codemcp-activitybar.svg", "svg/light/codemcp-outline-light.svg", "svg/dark/codemcp-outline-dark.svg", "svg/native/codemcp-high-contrast-light.svg", "svg/native/codemcp-high-contrast-dark.svg", "font/codemcp-icons.woff"]) cpSync(join(root, "assets", "branding", f), join(dir, "media", "branding", f.split("/").pop()));
