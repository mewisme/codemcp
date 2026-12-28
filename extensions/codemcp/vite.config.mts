import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The pages get the `web.*` messages only: `l10n/<lang>.json` is the catalog of the host too, which a page never needs.
const CATALOG = /(^|[\\/])l10n[\\/](en|vi)\.json$/;
export function webCatalog(): Plugin {
  return {
    name: "codemcp-web-catalog",
    enforce: "pre",
    resolveId(source) {
      const m = CATALOG.exec(source);
      return m ? `\0codemcp-catalog:${m[2]}` : undefined;
    },
    load(id) {
      if (!id.startsWith("\0codemcp-catalog:")) return undefined;
      const file = resolve(import.meta.dirname, "l10n", `${id.slice("\0codemcp-catalog:".length)}.json`);
      this.addWatchFile(file);
      const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
      return `export default ${JSON.stringify(Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("web."))))};`;
    },
  };
}

/** Writes the path of every module of the build to `out` for scripts/bundle.mjs. */
function moduleList(out: string): Plugin {
  return {
    name: "codemcp-module-list",
    generateBundle() {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify([...this.getModuleIds()]));
    },
  };
}

// The Webview pages are static, offline and loaded through webview.asWebviewUri (relative base, no dev server at runtime).
// One build per entry (CODEMCP_ENTRY): each page is a single script with no shared chunks, so the strict CSP
// (script-src with the page nonce only) covers everything it runs, and a page ships only the code it uses.
export const ENTRIES: Record<string, string> = {
  "control-center": "src/webview/control-center.tsx",
  "approval-detail": "src/webview/approval-detail.tsx",
  "browser-viewer": "src/webview/browser-viewer.tsx",
  sidebar: "src/webview/sidebar.tsx",
  "form-editor": "src/webview/form-editor.tsx",
};
const entry = process.env["CODEMCP_ENTRY"] ?? "control-center";
const input = ENTRIES[entry];
const modules = process.env["CODEMCP_MODULES"];
if (input === undefined) throw new Error(`unknown CODEMCP_ENTRY ${entry}`);

export default defineConfig({
  root: import.meta.dirname,
  base: "./",
  plugins: [webCatalog(), react(), tailwindcss(), ...(modules === undefined ? [] : [moduleList(modules)])],
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  build: {
    outDir: resolve(import.meta.dirname, "dist", "app"),
    emptyOutDir: process.env["CODEMCP_KEEP_OUT"] === undefined,
    modulePreload: false,
    cssCodeSplit: false,
    sourcemap: false,
    target: "es2022",
    rollupOptions: {
      input: { [entry]: resolve(import.meta.dirname, input) },
      output: {
        entryFileNames: "[name].js",
        codeSplitting: false,
        assetFileNames: (a) => (a.names.includes("style.css") ? `assets/${entry}.css` : "assets/[name][extname]"),
      },
    },
  },
});
