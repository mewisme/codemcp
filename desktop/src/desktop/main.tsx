import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "../index.css"

createRoot(document.getElementById("desktop-root")!).render(
  <StrictMode>
    <div data-codemcp-desktop-root />
  </StrictMode>
)
