import path from "path"
import { defineConfig, mergeConfig } from "vite"
import { sharedViteConfig } from "./vite.shared.ts"

export default defineConfig(
  mergeConfig(sharedViteConfig("node_modules/.vite-desktop"), {
    root: path.resolve(import.meta.dirname, "src/desktop"),
    build: {
      emptyOutDir: true,
      outDir: path.resolve(import.meta.dirname, "dist"),
    },
  })
)
