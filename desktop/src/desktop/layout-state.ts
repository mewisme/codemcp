import { useCallback, useState } from "react"

export const desktopRoutePaths = [
  "/home",
  "/openai",
  "/workspaces",
  "/agents",
  "/approvals",
  "/connections",
  "/runtime",
  "/advanced",
  "/activity",
  "/settings",
] as const

export type DesktopRoutePath = (typeof desktopRoutePaths)[number]

export type DesktopLayoutState = {
  route: DesktopRoutePath
  sidebarOpen: boolean
  homePanels: Record<string, number>
  openaiPanels: Record<string, number>
  openaiCollapsed: boolean
}

const storageKey = "codemcp-desktop-layout-v1"

const defaults: DesktopLayoutState = {
  route: "/home",
  sidebarOpen: true,
  homePanels: {
    primary: 68,
    context: 32,
  },
  openaiPanels: { primary: 65, fanout: 35 },
  openaiCollapsed: false,
}

export function readDesktopLayoutState(): DesktopLayoutState {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return defaults
    const value = JSON.parse(raw) as Partial<DesktopLayoutState>
    return {
      route: isDesktopRoute(value.route) ? value.route : defaults.route,
      sidebarOpen:
        typeof value.sidebarOpen === "boolean"
          ? value.sidebarOpen
          : defaults.sidebarOpen,
      homePanels: validPanelLayout(value.homePanels)
        ? value.homePanels
        : defaults.homePanels,
      openaiPanels: validOpenAIPanels(value.openaiPanels)
        ? value.openaiPanels
        : defaults.openaiPanels,
      openaiCollapsed:
        typeof value.openaiCollapsed === "boolean"
          ? value.openaiCollapsed
          : defaults.openaiCollapsed,
    }
  } catch {
    return defaults
  }
}

function validOpenAIPanels(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== "object") return false
  const layout = value as Record<string, unknown>
  return (
    typeof layout.primary === "number" &&
    typeof layout.fanout === "number" &&
    layout.primary >= 40 &&
    layout.primary <= 80 &&
    layout.fanout >= 20 &&
    layout.fanout <= 60 &&
    Math.abs(layout.primary + layout.fanout - 100) < 0.01
  )
}

export function useDesktopLayoutState() {
  const [state, setState] = useState<DesktopLayoutState>(readDesktopLayoutState)

  const update = useCallback((patch: Partial<DesktopLayoutState>) => {
    setState((current) => {
      const next = { ...current, ...patch }
      try {
        localStorage.setItem(storageKey, JSON.stringify(next))
      } catch {
        // Local layout persistence is best-effort.
      }
      return next
    })
  }, [])

  return { state, update }
}

export function isDesktopRoute(value: unknown): value is DesktopRoutePath {
  return (
    typeof value === "string" &&
    desktopRoutePaths.includes(value as DesktopRoutePath)
  )
}

function validPanelLayout(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== "object") return false
  const layout = value as Record<string, unknown>
  const primary = layout.primary
  const context = layout.context
  const collapsed = primary === 100 && context === 0
  return (
    (typeof primary === "number" && typeof context === "number" && collapsed) ||
    (typeof primary === "number" &&
      typeof context === "number" &&
      primary >= 45 &&
      primary <= 80 &&
      context >= 20 &&
      context <= 55 &&
      Math.abs(primary + context - 100) < 0.01)
  )
}
