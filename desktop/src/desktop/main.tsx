import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { ThemeProvider } from "@/components/theme-provider"
import { RuntimeClientProvider } from "@/lib/runtime-client-provider"

import "../index.css"
import "./shell.css"
import { desktopRuntimeClient } from "./runtime-client"
import { DesktopProbeShell } from "./shell"

createRoot(document.getElementById("desktop-root")!).render(
  <StrictMode>
    <ThemeProvider storageKey="codemcp-desktop-theme">
      <RuntimeClientProvider client={desktopRuntimeClient}>
        <div data-codemcp-desktop-root>
          <DesktopProbeShell />
        </div>
      </RuntimeClientProvider>
    </ThemeProvider>
  </StrictMode>
)
