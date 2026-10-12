import path from "path"
import { defineConfig, mergeConfig } from "vite"

import { sharedViteConfig } from "./vite.shared.ts"

export default defineConfig(
  mergeConfig(sharedViteConfig("node_modules/.vite-mini-app"), {
    build: {
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(import.meta.dirname, "mini-app.html"),
      },
      outDir: path.resolve(
        import.meta.dirname,
        "../internal/telegram/mini-app-dist"
      ),
    },
  })
)
