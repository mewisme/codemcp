import path from "path"
import { defineConfig, mergeConfig } from "vite"
import { sharedViteConfig } from "./vite.shared.ts"

export default defineConfig(
  mergeConfig(sharedViteConfig("node_modules/.vite-desktop"), {
    root: path.resolve(import.meta.dirname, "src/desktop"),
    // Vite's root is src/desktop, but wallpapers live in desktop/public.
    // Without an explicit publicDir, /backgrounds/*.webp returns 404.
    publicDir: path.resolve(import.meta.dirname, "public"),
    server: {
      host: "127.0.0.1",
      port: 1420,
      strictPort: true,
      watch: {
        ignored: ["**/src-tauri/**"],
      },
    },
    build: {
      emptyOutDir: true,
      rollupOptions: {
        input: {
          main: path.resolve(import.meta.dirname, "src/desktop/index.html"),
          surfaceProbe: path.resolve(
            import.meta.dirname,
            "src/desktop/surface-probe.html"
          ),
          nativeOverlay: path.resolve(
            import.meta.dirname,
            "src/desktop/overlay.html"
          ),
        },
      },
      outDir: path.resolve(import.meta.dirname, "dist"),
    },
  })
)
