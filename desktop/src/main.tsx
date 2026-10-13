import "./index.css"
import "./shell/shell.css"

import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { ThemeProvider } from "@/components/layout/theme-provider"
import { RuntimeClientProvider } from "@/lib/runtime-client-provider"
import { desktopRuntimeClient } from "@/runtime/runtime-client"

import { DesktopApp } from "./app"

createRoot(document.getElementById("desktop-root")!).render(
  <StrictMode>
    <ThemeProvider storageKey="codemcp-desktop-theme">
      <RuntimeClientProvider client={desktopRuntimeClient}>
        <div data-codemcp-desktop-root>
          <DesktopApp />
        </div>
      </RuntimeClientProvider>
    </ThemeProvider>
  </StrictMode>
)
