import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "../index.css"
import { TooltipProvider } from "@/components/ui/tooltip"
import { MiniApp } from "@/mini-app/app"
import { KeyframeryTabsProvider } from "@/components/keyframery/tabs-provider"

createRoot(document.getElementById("mini-app-root")!).render(
  <StrictMode>
    <TooltipProvider>
      <KeyframeryTabsProvider>
        <MiniApp />
      </KeyframeryTabsProvider>
    </TooltipProvider>
  </StrictMode>
)
