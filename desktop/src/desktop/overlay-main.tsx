import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "../index.css"
import "./shell.css"
import "./overlay-style.css"
import { NativeOverlayRoot } from "./native-overlay-root"

createRoot(document.getElementById("native-overlay-root")!).render(
  <StrictMode>
    <NativeOverlayRoot />
  </StrictMode>
)
