import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { RouterProvider } from "react-router-dom"

import "./index.css"
import { ThemeProvider } from "@/components/layout/theme-provider.tsx"
import { KeyframeryTabsProvider } from "@/components/keyframery/tabs-provider"
import { createAdminRouter } from "@/router"

const router = createAdminRouter()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <KeyframeryTabsProvider>
        <RouterProvider router={router} />
      </KeyframeryTabsProvider>
    </ThemeProvider>
  </StrictMode>
)
