import path from "path"
import { defineConfig, mergeConfig } from "vite"
import { sharedViteConfig } from "./vite.shared.ts"

export default defineConfig(
  mergeConfig(sharedViteConfig("node_modules/.vite-admin"), {
    build: {
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(import.meta.dirname, "index.html"),
      },
      outDir: path.resolve(
        import.meta.dirname,
        "../internal/interface/web/dist"
      ),
    },
  })
)
