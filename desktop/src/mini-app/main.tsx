import "../index.css"

import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { KeyframeryTabsProvider } from "@/components/keyframery/tabs-provider"
import { TooltipProvider } from "@/components/ui/tooltip"
import { MiniApp } from "@/mini-app/app"

createRoot(document.getElementById("mini-app-root")!).render(
  <StrictMode>
    <TooltipProvider>
      <KeyframeryTabsProvider>
        <MiniApp />
      </KeyframeryTabsProvider>
    </TooltipProvider>
  </StrictMode>
)
