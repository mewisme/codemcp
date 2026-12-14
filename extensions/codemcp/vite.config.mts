import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The Webview pages are static, offline and loaded through webview.asWebviewUri (relative base, no dev server at runtime).
// One build per entry (CODEMCP_ENTRY): each page is a single script with no shared chunks, so the strict CSP
// (script-src with the page nonce only) covers everything it runs, and a page ships only the code it uses.
export const ENTRIES: Record<string, string> = {
  "control-center": "src/webview/control-center.tsx",
  "approval-detail": "src/webview/approval-detail.tsx",
};
const entry = process.env["CODEMCP_ENTRY"] ?? "control-center";
const input = ENTRIES[entry];
if (input === undefined) throw new Error(`unknown CODEMCP_ENTRY ${entry}`);

export default defineConfig({
  root: import.meta.dirname,
  base: "./",
  plugins: [react(), tailwindcss()],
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
