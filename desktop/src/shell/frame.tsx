import { type ReactNode, useState } from "react"
import { HashRouter, useLocation } from "react-router-dom"

import { DesktopCanvasShell } from "../presentation/canvas-hero"
import {
  DesktopPresentationProvider,
  useDesktopPresentation,
} from "../presentation/state"
import { activeDesktopNavigationPath, navigation } from "./navigation-model"
import { DesktopStatusBar } from "./statusbar"
import { DesktopStatusBarLeftSlotContext } from "./statusbar-slots"
import { DesktopTitlebar } from "./titlebar"
import { DesktopTitlebarSlotContext } from "./titlebar-slots"

/** One presentation owner and one router for every Desktop shell route. */
export function DesktopShellFrame({ children }: { children: ReactNode }) {
  return (
    <DesktopPresentationProvider>
      <DesktopCanvasShell>
        <HashRouter>
          <DesktopShellFrameContent>{children}</DesktopShellFrameContent>
        </HashRouter>
      </DesktopCanvasShell>
    </DesktopPresentationProvider>
  )
}

function DesktopShellFrameContent({ children }: { children: ReactNode }) {
  const { preferences } = useDesktopPresentation()
  const location = useLocation()
  const [left, setLeft] = useState<HTMLDivElement | null>(null)
  const [pageActions, setPageActions] = useState<HTMLDivElement | null>(null)
  const [pageLeading, setPageLeading] = useState<HTMLDivElement | null>(null)
  const [headerPageActions, setHeaderPageActions] =
    useState<HTMLDivElement | null>(null)
  const [right, setRight] = useState<HTMLDivElement | null>(null)
  const [statusBarLeft, setStatusBarLeft] = useState<HTMLDivElement | null>(
    null
  )
  const [pageTitle, setPageTitle] = useState<{
    path: string
    label: string
  } | null>(null)
  const activePath = activeDesktopNavigationPath(location.pathname)
  const pageLabel =
    pageTitle?.path === location.pathname
      ? pageTitle.label
      : navigation.find((item) => item.path === activePath)?.label

  return (
    <DesktopStatusBarLeftSlotContext.Provider value={statusBarLeft}>
      <DesktopTitlebarSlotContext.Provider
        value={{
          left,
          pageActions,
          pageLeading,
          right,
          headerPageActions,
          setHeaderPageActions,
          setPageLeading,
          setPageTitle,
        }}
      >
        <div className="flex h-full min-h-0 flex-col">
          <DesktopTitlebar
            headerLayout={preferences.headerLayout}
            pageLabel={pageLabel}
            leftSlotRef={setLeft}
            pageActionsSlotRef={setPageActions}
            rightSlotRef={setRight}
            onOpenCommand={() =>
              window.dispatchEvent(new Event("desktop:open-command"))
            }
          />
          <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
          <DesktopStatusBar leftSlotRef={setStatusBarLeft} />
        </div>
      </DesktopTitlebarSlotContext.Provider>
    </DesktopStatusBarLeftSlotContext.Provider>
  )
}
