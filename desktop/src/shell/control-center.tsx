import { isTauri } from "@tauri-apps/api/core"
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { useLocation, useNavigate } from "react-router-dom"
import { toast } from "sonner"

import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { RuntimeClient } from "@/lib/runtime-client"
import { useRuntimeClient } from "@/lib/runtime-client-context"
import { RuntimeClientProvider } from "@/lib/runtime-client-provider"
import { cn } from "@/lib/utils"
import {
  type DesktopRuntimeBinding,
  DesktopRuntimeClient,
} from "@/runtime/runtime-client"
import { useDesktopRuntimeShell } from "@/runtime/runtime-shell"
import { DesktopRuntimeToast } from "@/runtime/runtime-toast"
import { RuntimeStatusStore } from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"

import { useDesktopDeveloperMode } from "../lifecycle/developer-mode"
import { useDesktopNativeNavigation } from "../lifecycle/navigation"
import { setDesktopSurfaceRouteActive } from "../native"
import { DesktopApprovalAttentionWithStatus } from "../operator/approvals/attention-status"
import { DesktopCanvasPageEffect } from "../presentation/canvas-hero"
import { useDesktopPresentation } from "../presentation/state"
import type { DesktopSetupClient } from "../setup/client"
import { DesktopCommandPalette } from "./command-palette"
import { DataHealthProvider } from "./data-health"
import { DesktopShellFrame } from "./frame"
import { DesktopHeader, DesktopHeaderActions } from "./header"
import {
  type DesktopRoutePath,
  isDesktopRoute,
  useDesktopLayoutState,
} from "./layout-state"
import { DesktopSidebar } from "./navigation"
import {
  activeDesktopNavigationPath,
  isPaneOwnedPath,
  pageContentWidthClass,
} from "./navigation-model"
import { desktopOverlayReady } from "./overlay-readiness"
import { DesktopShellRoutes } from "./routes"
import { type SettingsSection, settingsSections } from "./settings-model"
import { DesktopSettingsPage } from "./settings-page"
import { DesktopRuntimeStatusBarItem } from "./statusbar"
import { useDesktopStatusBarLeftSlot } from "./statusbar-slots"
import { useDesktopTitlebarSlots } from "./titlebar-slots"
import { DesktopTunnelReconnectControl } from "./tunnel-reconnect-control"
import { useDesktopCommandPalette } from "./use-command-palette"
import { useDesktopTunnelReconnect } from "./use-tunnel-reconnect"

const sidebarStyle = {
  "--sidebar-width": "15.5rem",
  "--sidebar-width-icon": "3.25rem",
} as CSSProperties

const unavailableRuntimeSession: DesktopRuntimeBinding = { targetId: "" }

export function DesktopControlCenter({
  setupClient,
  onNativeWebviewPageChange,
}: {
  setupClient: DesktopSetupClient
  onNativeWebviewPageChange: (active: boolean) => void
}) {
  const runtimeClient = useRuntimeClient()
  return (
    <DesktopShellFrame>
      <DesktopControlCenterShell
        setupClient={setupClient}
        runtimeClient={runtimeClient}
        onNativeWebviewPageChange={onNativeWebviewPageChange}
      />
    </DesktopShellFrame>
  )
}

function DesktopControlCenterShell({
  setupClient,
  runtimeClient,
  onNativeWebviewPageChange,
}: {
  setupClient: DesktopSetupClient
  runtimeClient: RuntimeClient
  onNativeWebviewPageChange: (active: boolean) => void
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const { state: layout, update: updateLayout } = useDesktopLayoutState()
  const { commandOpen, setCommandOpen } = useDesktopCommandPalette()
  const [systemOpen, setSystemOpen] = useState(false)
  const [tunnelOpen, setTunnelOpen] = useState(false)
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("appearance")
  const { enabled: developerModeEnabled, setEnabled: setDeveloperModeEnabled } =
    useDesktopDeveloperMode()
  const { preferences } = useDesktopPresentation()
  const titlebarSlots = useDesktopTitlebarSlots()
  const statusBarLeftSlot = useDesktopStatusBarLeftSlot()
  const titlebarMode = preferences.headerLayout === "titlebar"
  const setPageTitle = titlebarSlots.setPageTitle
  useEffect(() => {
    setPageTitle?.(
      location.pathname === "/settings"
        ? { path: "/settings", label: settingsSections[settingsSection].label }
        : null
    )
  }, [location.pathname, settingsSection, setPageTitle])

  const runtime = useDesktopRuntimeShell(setupClient)
  const sessionTargetId = runtime.session?.targetId ?? ""
  const sessionGeneration = runtime.session?.generation
  const sessionRunId = runtime.session?.runId
  const session = useMemo(
    () =>
      sessionTargetId && sessionGeneration !== undefined && sessionRunId
        ? {
            targetId: sessionTargetId,
            generation: sessionGeneration,
            runId: sessionRunId,
          }
        : null,
    [sessionTargetId, sessionGeneration, sessionRunId]
  )
  const operatorTarget = session?.targetId ?? ""
  const { selectTarget, targets, snapshot } = runtime
  const activeTargetId = snapshot?.active_target_id
  const operatorConnection = runtime.snapshot?.connection ?? {
    phase: "disconnected" as const,
    control_connected: false,
    stream_connected: false,
    reconnect_attempt: 0,
    runtime_replacements: 0,
  }
  const [approvalOpen, setApprovalOpen] = useState(false)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const webviewObscured =
    commandOpen || systemOpen || tunnelOpen || approvalOpen || workspaceMenuOpen
  const boundRuntimeClient = useMemo(
    () =>
      runtimeClient instanceof DesktopRuntimeClient
        ? runtimeClient.withBinding(session ?? unavailableRuntimeSession)
        : runtimeClient,
    [runtimeClient, session]
  )
  const boundSetupClient = useMemo(
    () =>
      setupClient.withRuntimeSession?.(session ?? unavailableRuntimeSession) ??
      setupClient,
    [setupClient, session]
  )
  const statusStore = useMemo(
    () =>
      session && boundRuntimeClient instanceof DesktopRuntimeClient
        ? new RuntimeStatusStore(boundRuntimeClient, session)
        : null,
    [boundRuntimeClient, session]
  )
  const tunnel = useDesktopTunnelReconnect(
    boundRuntimeClient,
    session,
    undefined,
    statusStore
  )

  useEffect(() => {
    if (
      isDesktopRoute(activeDesktopNavigationPath(location.pathname)) &&
      activeDesktopNavigationPath(location.pathname) !== layout.route
    ) {
      updateLayout({
        route: activeDesktopNavigationPath(
          location.pathname
        ) as DesktopRoutePath,
      })
    }
  }, [layout.route, location.pathname, updateLayout])

  const activePath = activeDesktopNavigationPath(location.pathname)
  const paneOwnedPage = isPaneOwnedPath(activePath)
  useEffect(() => {
    onNativeWebviewPageChange(activePath === "/openai")
    return () => onNativeWebviewPageChange(false)
  }, [activePath, onNativeWebviewPageChange])

  useEffect(() => {
    if (activePath !== "/openai" && tunnelOpen) {
      queueMicrotask(() => setTunnelOpen(false))
    }
  }, [activePath, tunnelOpen])
  const [parkingReceipt, setParkingReceipt] = useState<{
    path: string
    ready: boolean
  } | null>(null)
  const nativeSurfaceActive = activePath === "/openai" && !webviewObscured
  const overlayReady = desktopOverlayReady(
    isTauri(),
    activePath,
    nativeSurfaceActive,
    parkingReceipt
  )
  useLayoutEffect(() => {
    // Native children sit above all React routes. The shell route is the
    // authority even when a former presenter has a pending show/reconcile.
    // Only show React portals after Tauri confirms the Win32 placement.
    let cancelled = false
    let retryTimer: number | undefined
    // Clear the previous receipt before the next paint without a synchronous
    // state update in the layout effect. A rapid close/reopen must re-park.
    queueMicrotask(() => {
      if (!cancelled) setParkingReceipt(null)
    })
    const syncRoute = (attempt: number) => {
      if (cancelled) return
      void setDesktopSurfaceRouteActive(nativeSurfaceActive)
        .then(() => {
          if (!cancelled && !nativeSurfaceActive)
            setParkingReceipt({ path: activePath, ready: true })
        })
        .catch((error: unknown) => {
          if (cancelled) return
          // Runtime cleanup and WebView2 placement can overlap a popover
          // opening. Retry transient failures, but never show an unparked
          // native child beneath a trusted Desktop overlay.
          if (attempt < 2) {
            retryTimer = window.setTimeout(() => syncRoute(attempt + 1), 150)
          } else if (!nativeSurfaceActive) {
            toast.error("Unable to move ChatGPT behind the Desktop dialog.", {
              description: String(error),
            })
          }
        })
    }
    syncRoute(0)
    return () => {
      cancelled = true
      window.clearTimeout(retryTimer)
    }
  }, [activePath, nativeSurfaceActive])
  const go = useCallback(
    (path: DesktopRoutePath, search = "") => {
      setCommandOpen(false)
      setTunnelOpen(false)
      navigate({ pathname: path, search })
    },
    [navigate, setCommandOpen]
  )

  useDesktopNativeNavigation({
    ready: Boolean(snapshot),
    activeTargetId,
    targets,
    selectTarget,
    navigate,
  })

  return (
    <RuntimeClientProvider client={boundRuntimeClient}>
      <RuntimeStatusContext.Provider value={statusStore}>
        <DataHealthProvider>
          <TooltipProvider>
            <SidebarProvider
              open={layout.sidebarOpen}
              onOpenChange={(sidebarOpen) => updateLayout({ sidebarOpen })}
              style={sidebarStyle}
              className={cn(
                "desktop-shell-sidebar h-full min-h-0 overflow-hidden bg-background",
                preferences.mode === "canvas" &&
                  "desktop-canvas-mode bg-transparent"
              )}
            >
              <DesktopSidebar
                activePath={activePath}
                developerModeEnabled={developerModeEnabled}
                phase={runtime.phase}
                activeTargetName={runtime.activeTarget?.name}
                canvasMode={preferences.mode === "canvas"}
                onNavigate={go}
              />

              {titlebarMode && titlebarSlots.left
                ? createPortal(
                    <div
                      data-desktop-titlebar-page-controls
                      className="flex items-center gap-1"
                    >
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <SidebarTrigger
                            data-desktop-sidebar-trigger="titlebar"
                            aria-label="Toggle Sidebar"
                            className="size-7!"
                          />
                        </TooltipTrigger>
                        <TooltipContent side="bottom" sideOffset={6}>
                          Toggle sidebar
                        </TooltipContent>
                      </Tooltip>
                    </div>,
                    titlebarSlots.left
                  )
                : null}
              {titlebarMode &&
              activePath === "/openai" &&
              titlebarSlots.pageLeading
                ? createPortal(
                    <DesktopTunnelReconnectControl
                      model={tunnel}
                      open={tunnelOpen && overlayReady}
                      onOpenChange={setTunnelOpen}
                      compact
                    />,
                    titlebarSlots.pageLeading
                  )
                : null}
              {titlebarMode && titlebarSlots.right
                ? createPortal(
                    <DesktopHeaderActions
                      compact
                      phase={runtime.phase}
                      target={runtime.activeTarget ?? null}
                      statusRunId={session?.runId ?? ""}
                      statusGeneration={session?.generation ?? -1}
                      tunnel={tunnel}
                      systemOpen={systemOpen && overlayReady}
                      onSystemOpenChange={setSystemOpen}
                      developerModeEnabled={developerModeEnabled}
                      onRefresh={() => void runtime.refresh()}
                      onOpenRuntime={() => go("/runtime")}
                      onOpenActivity={() => go("/activity", "?tab=activity")}
                      onOpenAppearance={() => {
                        setSystemOpen(false)
                        setSettingsSection("appearance")
                        go("/settings")
                      }}
                      onOpenDeveloper={() => {
                        setSystemOpen(false)
                        go("/runtime", "?section=developer")
                      }}
                    />,
                    titlebarSlots.right
                  )
                : null}
              {statusBarLeftSlot
                ? createPortal(
                    <DesktopRuntimeStatusBarItem
                      phase={runtime.phase}
                      targetName={runtime.activeTarget?.name}
                    />,
                    statusBarLeftSlot
                  )
                : null}

              <SidebarInset
                className={cn(
                  "min-h-0 w-0 min-w-0 flex-1 overflow-hidden",
                  preferences.mode === "canvas" && "bg-background/50"
                )}
              >
                {!titlebarMode ? (
                  <DesktopHeader
                    phase={runtime.phase}
                    target={runtime.activeTarget ?? null}
                    statusRunId={session?.runId ?? ""}
                    statusGeneration={session?.generation ?? -1}
                    tunnel={tunnel}
                    systemOpen={systemOpen && overlayReady}
                    onSystemOpenChange={setSystemOpen}
                    developerModeEnabled={developerModeEnabled}
                    onRefresh={() => void runtime.refresh()}
                    onOpenRuntime={() => go("/runtime")}
                    onOpenActivity={() => go("/activity", "?tab=activity")}
                    tunnelOpen={tunnelOpen && overlayReady}
                    onTunnelOpenChange={setTunnelOpen}
                    showTunnel={activePath === "/openai"}
                    onOpenAppearance={() => {
                      setSystemOpen(false)
                      setSettingsSection("appearance")
                      go("/settings")
                    }}
                    onOpenDeveloper={() => {
                      setSystemOpen(false)
                      go("/runtime", "?section=developer")
                    }}
                  />
                ) : null}

                <DesktopCanvasPageEffect
                  nativeSurface={location.pathname === "/openai"}
                  paneOwned={paneOwnedPage}
                  className={cn(
                    "min-h-0 flex-1 bg-muted/25",
                    preferences.mode === "canvas" && "bg-transparent"
                  )}
                >
                  <div
                    data-desktop-page-content
                    className={cn(
                      "mx-auto flex w-full min-w-0 flex-col",
                      pageContentWidthClass(activePath),
                      location.pathname === "/openai"
                        ? "h-full min-h-0 p-3 sm:p-4"
                        : paneOwnedPage
                          ? "h-full min-h-0 p-4 sm:p-6 sm:pb-2 xl:px-8"
                          : "min-h-full p-4 sm:p-6 sm:pb-2 xl:px-8"
                    )}
                  >
                    <DesktopRuntimeToast
                      phase={runtime.phase}
                      error={runtime.error}
                      target={
                        runtime.targets.find(
                          (item) => item.target_id === runtime.selectedTargetId
                        ) ?? null
                      }
                      connection={operatorConnection}
                      attachment={runtime.attachment}
                      onRefresh={() => void runtime.refresh()}
                      onNavigate={go}
                    />
                    <div
                      data-desktop-route-surface
                      className={cn(
                        "@container/panes flex min-w-0 flex-1 flex-col",
                        (location.pathname === "/openai" || paneOwnedPage) &&
                          "min-h-0"
                      )}
                    >
                      <DesktopShellRoutes
                        activePath={activePath}
                        developerModeEnabled={developerModeEnabled}
                        layout={layout}
                        updateLayout={updateLayout}
                        runtime={runtime}
                        boundRuntimeClient={boundRuntimeClient}
                        session={session}
                        operatorConnection={operatorConnection}
                        webviewObscured={webviewObscured}
                        overlayReady={overlayReady}
                        onWorkspaceMenuOpenChange={setWorkspaceMenuOpen}
                        settingsPage={
                          <DesktopSettingsPage
                            section={settingsSection}
                            onSectionChange={setSettingsSection}
                            developerModeEnabled={developerModeEnabled}
                            onDeveloperModeUnlock={() => {
                              void setDeveloperModeEnabled(true)
                                .then(() =>
                                  toast.success("Developer mode unlocked")
                                )
                                .catch((error) =>
                                  toast.error(
                                    "Developer mode could not be enabled",
                                    {
                                      description: String(error),
                                    }
                                  )
                                )
                            }}
                            onDeveloperModeDisable={() => {
                              void setDeveloperModeEnabled(false).catch(
                                (error) =>
                                  toast.error(
                                    "Developer mode could not be disabled",
                                    {
                                      description: String(error),
                                    }
                                  )
                              )
                            }}
                          />
                        }
                        setupClient={boundSetupClient}
                        onSelectRuntimeTarget={selectTarget}
                      />
                    </div>
                  </div>
                </DesktopCanvasPageEffect>
              </SidebarInset>

              {commandOpen ? (
                <DesktopCommandPalette
                  open={commandOpen && overlayReady}
                  developerModeEnabled={developerModeEnabled}
                  currentPath={location.pathname}
                  runtimePhase={runtime.phase}
                  runtimeTargets={runtime.targets}
                  selectedRuntimeTargetId={runtime.selectedTargetId}
                  sidebarOpen={layout.sidebarOpen}
                  onOpenChange={setCommandOpen}
                  onNavigate={go}
                  onRefreshRuntime={() => void runtime.refresh()}
                  onSelectRuntimeTarget={(targetId) =>
                    void selectTarget(targetId)
                  }
                  onToggleSidebar={() =>
                    updateLayout({ sidebarOpen: !layout.sidebarOpen })
                  }
                  onOpenSettings={(section) => {
                    setSettingsSection(section)
                    go("/settings")
                  }}
                />
              ) : null}
              <DesktopApprovalAttentionWithStatus
                connected={runtime.phase === "connected"}
                targetId={operatorTarget}
                generation={session?.generation}
                runId={session?.runId}
                onOpenChange={setApprovalOpen}
                presentationReady={overlayReady}
              />
              <span
                className="sr-only"
                data-desktop-presentation-mode={preferences.mode}
              >
                {preferences.mode === "canvas"
                  ? "Canvas presentation enabled"
                  : "Standard presentation enabled"}
              </span>
            </SidebarProvider>
          </TooltipProvider>
        </DataHealthProvider>
      </RuntimeStatusContext.Provider>
    </RuntimeClientProvider>
  )
}
