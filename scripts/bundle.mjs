// Bundles the extension with esbuild. The component version comes from the extension's own package.json so a
// build can never disagree with its manifest (runtime compares it with the gateway and the native module).
import { build } from "esbuild";
import { readFileSync } from "node:fs";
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
