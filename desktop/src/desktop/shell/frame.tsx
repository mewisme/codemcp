import type { ReactNode } from "react"
import { HashRouter } from "react-router-dom"
import { DesktopCanvasShell } from "../presentation/canvas-hero"
import { DesktopPresentationProvider } from "../presentation/state"
import { DesktopTitlebar } from "../titlebar"

/** One presentation owner and one router for every Desktop shell route. */
export function DesktopShellFrame({ children }: { children: ReactNode }) {
  return (
    <DesktopPresentationProvider>
      <DesktopCanvasShell>
        <div className="flex h-full min-h-0 flex-col">
          <DesktopTitlebar
            onOpenCommand={() =>
              window.dispatchEvent(new Event("desktop:open-command"))
            }
          />
          <div className="min-h-0 flex-1 overflow-hidden">
            <HashRouter>{children}</HashRouter>
          </div>
        </div>
      </DesktopCanvasShell>
    </DesktopPresentationProvider>
  )
}
