import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { ThemeProvider } from "@/components/theme-provider"

import "../index.css"
import "./shell.css"
import { DesktopProbeShell } from "./shell"

createRoot(document.getElementById("desktop-root")!).render(
  <StrictMode>
    <ThemeProvider storageKey="codemcp-desktop-theme">
      <div data-codemcp-desktop-root>
        <DesktopProbeShell />
      </div>
    </ThemeProvider>
  </StrictMode>
)
