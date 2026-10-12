import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import path from "path"
import type { UserConfig } from "vite"

export function sharedViteConfig(cacheDir: string): UserConfig {
  return {
    cacheDir,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
  }
}
