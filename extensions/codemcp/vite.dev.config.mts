import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { webCatalog } from "./vite.config.mts";

// Development server for the Webview pages (`pnpm dev:webview`). The editor's Webviews load their modules from it when the
// extension runs with CODEMCP_WEBVIEW_DEV=http://127.0.0.1:5173 (src/ui/webview-dev.ts), so a saved edit hot-reloads in place.
// Not part of any build or package; the production config is vite.config.mts.
const root = import.meta.dirname;
export default defineConfig({
  root,
  plugins: [webCatalog(), react(), tailwindcss()],
  resolve: { alias: { "@": resolve(root, "src") } },
  optimizeDeps: { entries: ["src/webview/*.tsx"] },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true, // CODEMCP_WEBVIEW_DEV names this origin
    // The Webview's origin is vscode-webview://, which Vite's default CORS rule refuses; the HMR socket must name this host.
    cors: { origin: /^vscode-webview:\/\// },
    hmr: { protocol: "ws", host: "127.0.0.1", port: 5173 },
  },
});
