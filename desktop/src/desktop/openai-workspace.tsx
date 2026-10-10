import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUpRight,
  Bot,
  CircleCheck,
  Eye,
  EyeOff,
  GripVertical,
  LogIn,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Square,
  Sparkles,
  X,
} from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"

import {
  focusDesktopSurface,
  invokeDesktopRuntimeOperation,
  readDesktopOpenAIState,
  setDesktopSurfaceBounds,
  type DesktopOpenAIState,
  type DesktopChatGPTStatus,
} from "./native"
import { setNativeSurfaceVisibilityInOrder } from "./native-surface-visibility"
import {
  isExecutingOpenAIAgent,
  projectOpenAIChildren,
  type ChildTab,
} from "./openai-projection"
import type { DesktopShellPhase } from "./runtime-shell"
import { DesktopPageHeaderActions } from "./page-header-actions"

// Closing a tab only dismisses presentation history. Transitional states
// are not terminal and must not expose a misleading Close action.
const closableAgentStates = new Set([
  "completed",
  "failed",
  "cancelled",
  "blocked",
  "partial",
  "expired",
  "released",
])

function isClosableAgent(state: string): boolean {
  return closableAgentStates.has(state.toLowerCase())
}

function useOpenAIState(connected: boolean, targetId: string) {
  const [data, setData] = useState<DesktopOpenAIState | null>(null)
  const [error, setError] = useState("")
  const [refreshCount, setRefreshCount] = useState(0)
  const refresh = useCallback(() => setRefreshCount((value) => value + 1), [])

  useEffect(() => {
    let disposed = false
    if (!connected || !targetId) return
    const load = async () => {
      try {
        const state = await readDesktopOpenAIState()
        if (!disposed && state.target_id === targetId) {
          setData(state)
          setError("")
        }
      } catch (value) {
        if (!disposed)
          setError(value instanceof Error ? value.message : String(value))
      }
    }
    void load()
    const interval = window.setInterval(() => void load(), 1200)
    return () => {
      disposed = true
      window.clearInterval(interval)
    }
  }, [connected, targetId, refreshCount])

  return {
    data: connected && data?.target_id === targetId ? data : null,
    error,
    refresh,
  }
}

// WebViews are native children, not React DOM descendants. This rectangle is intentionally empty.
function NativeSurfaceRegion({
  surfaceId,
  active,
  obscured,
  label,
  emptyDescription,
  resizePreview = false,
  revealNonce = 0,
  keepVisible = false,
  onNativeReady,
}: {
  surfaceId?: string
  active: boolean
  obscured: boolean
  label: string
  emptyDescription?: string
  resizePreview?: boolean
  revealNonce?: number
  keepVisible?: boolean
  onNativeReady?: (surfaceId: string) => void
}) {
  const element = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = element.current
    if (!surfaceId || !node || !active || obscured) return
    let cancelled = false
    let frame = 0
    let inFlight = false
    let shown = false
    let wantedVisible = false
    let retryAfter = 0
    type Bounds = { x: number; y: number; width: number; height: number }
    let lastBounds: Bounds | null = null
    let queuedBounds: Bounds | null = null

    const flush = async () => {
      if (inFlight || cancelled) return
      inFlight = true
      try {
        // A wheel gesture or a layout transition can update the DOM multiple
        // times before a Tauri command completes. Apply only the newest
        // rectangle, in order, instead of racing stale native moves.
        while (queuedBounds && !cancelled) {
          const bounds = queuedBounds
          queuedBounds = null
          await setDesktopSurfaceBounds(surfaceId, bounds)
        }
        if (!cancelled && wantedVisible && !shown) {
          await setNativeSurfaceVisibilityInOrder(surfaceId, true)
          shown = true
          onNativeReady?.(surfaceId)
        }
      } catch {
        // Do not cache a failed bounds/visibility update as a completed
        // geometry change. Retry later, even if the DOM rectangle is stable.
        lastBounds = null
        shown = false
        retryAfter = Date.now() + 1000
      } finally {
        inFlight = false
        if (!cancelled && queuedBounds) void flush()
      }
    }

    const sync = () => {
      if (cancelled || Date.now() < retryAfter) return
      const rect = node.getBoundingClientRect()
      const insideWindow =
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth
      if (rect.width < 1 || rect.height < 1 || !insideWindow) {
        wantedVisible = false
        // Re-entering the viewport must always reapply bounds before showing
        // the native window, even if it returns to the same coordinates.
        lastBounds = null
        queuedBounds = null
        if (shown) {
          shown = false
          void setNativeSurfaceVisibilityInOrder(surfaceId, false).catch(
            () => {}
          )
        }
        return
      }
      wantedVisible = true
      const bounds = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      }
      if (
        lastBounds?.x === bounds.x &&
        lastBounds?.y === bounds.y &&
        lastBounds?.width === bounds.width &&
        lastBounds?.height === bounds.height
      )
        return
      lastBounds = bounds
      queuedBounds = bounds
      void flush()
    }
    const watchLayout = () => {
      sync()
      frame = window.requestAnimationFrame(watchLayout)
    }
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    window.addEventListener("resize", sync)
    window.addEventListener("scroll", sync, true)
    sync()
    const watchdog = keepVisible
      ? window.setInterval(() => {
          if (cancelled || !shown || !wantedVisible || inFlight) return
          // Reassert primary visibility without recreating the WebView or
          // navigating away. This heals external/stale hide commands even
          // when layout and React props are unchanged.
          void setNativeSurfaceVisibilityInOrder(surfaceId, true).catch(() => {
            lastBounds = null
            shown = false
          })
        }, 6000)
      : null
    // ResizeObserver cannot see an element moving without changing size,
    // e.g. when a status banner appears above the native surface. Inspect
    // its rectangle per paint, but send IPC only if geometry has changed.
    frame = window.requestAnimationFrame(watchLayout)
    return () => {
      cancelled = true
      if (watchdog !== null) window.clearInterval(watchdog)
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener("resize", sync)
      window.removeEventListener("scroll", sync, true)
      void setNativeSurfaceVisibilityInOrder(surfaceId, false).catch(() => {})
    }
  }, [surfaceId, active, obscured, onNativeReady, revealNonce, keepVisible])

  return (
    <div
      ref={element}
      data-native-surface={surfaceId ?? "unattached"}
      aria-label={label}
      className={
        surfaceId
          ? "relative min-h-0 flex-1 overflow-hidden bg-transparent"
          : "relative min-h-0 flex-1 overflow-hidden rounded-lg border bg-background shadow-xs"
      }
    >
      {!surfaceId && (
        <Empty className="h-full min-h-[15rem] border-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Sparkles />
            </EmptyMedia>
            <EmptyTitle>Native ChatGPT surface unavailable</EmptyTitle>
            <EmptyDescription>
              {emptyDescription ??
                "Attach a supported Desktop runtime and complete ChatGPT setup. Native surfaces are created by the Go runtime."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {surfaceId && resizePreview && (
        <div
          aria-hidden="true"
          data-native-resize-preview={surfaceId}
          className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-lg border border-border/70 bg-card px-4 text-center text-muted-foreground"
        >
          <GripVertical className="size-5 opacity-60" />
          <span className="max-w-full truncate text-sm font-medium text-foreground">
            {label}
          </span>
          <span className="text-xs">Release to resize WebView</span>
        </div>
      )}
    </div>
  )
}

type WorkspaceProps = {
  phase: DesktopShellPhase
  targetId: string
  panels: Record<string, number>
  collapsed: boolean
  obscured: boolean
  onPanelsChange: (value: Record<string, number>) => void
  onCollapsedChange: (value: boolean) => void
}

export function DesktopOpenAIWorkspace(props: WorkspaceProps) {
  return <TargetOpenAIWorkspace key={props.targetId} {...props} />
}

function TargetOpenAIWorkspace({
  phase,
  targetId,
  panels,
  collapsed,
  obscured,
  onPanelsChange,
  onCollapsedChange,
}: WorkspaceProps) {
  const connected = phase === "connected"
  const { data, error, refresh } = useOpenAIState(connected, targetId)
  const [selected, setSelected] = useState("")
  const [hidden, setHidden] = useState<string[]>([])
  const [retainedTabs, setRetainedTabs] = useState<ChildTab[]>([])
  const [dismissedTabs, setDismissedTabs] = useState<string[]>([])
  const [cancelling, setCancelling] = useState("")
  const [actionError, setActionError] = useState("")
  const [chatGPTStatus, setChatGPTStatus] =
    useState<DesktopChatGPTStatus | null>(null)
  const [statusError, setStatusError] = useState("")
  const [signingIn, setSigningIn] = useState(false)
  const [primaryRevealNonce, setPrimaryRevealNonce] = useState(0)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  // Native WebView2 children are composited above HTML portals. While a menu
  // overlaps their bounds, suspend the surface instead of rendering the menu
  // behind an opaque child window. Reactivate it when the menu closes.
  const menuOccluded = detailsOpen || tabMenuOpen
  const [resizePhase, setResizePhase] = useState<
    "idle" | "dragging" | "settling"
  >("idle")
  const resizePhaseRef = useRef<"idle" | "dragging" | "settling">("idle")
  const resizePendingRef = useRef(new Set<string>())
  const resizeFrameRef = useRef<number | null>(null)
  const resizeTimeoutRef = useRef<number | null>(null)
  const tabIncarnationRef = useRef("")
  const loginInFlight = useRef(false)
  const autoRestoreAttempted = useRef("")

  useEffect(() => {
    if (!connected || !targetId) return
    let disposed = false
    const checkStatus = async () => {
      try {
        const status =
          await invokeDesktopRuntimeOperation<DesktopChatGPTStatus>(
            "integration.chatgpt-web.status",
            undefined,
            false,
            targetId,
            data?.connection_generation,
            data?.run_id
          )
        if (!disposed) {
          setChatGPTStatus(status)
          setStatusError("")
        }
      } catch (value) {
        if (!disposed) {
          setStatusError(value instanceof Error ? value.message : String(value))
        }
      }
    }
    void checkStatus()
    const interval = window.setInterval(() => void checkStatus(), 5000)
    return () => {
      disposed = true
      window.clearInterval(interval)
    }
  }, [connected, targetId, data?.connection_generation, data?.run_id])

  const login = useCallback(async () => {
    if (
      !connected ||
      !chatGPTStatus?.enabled ||
      !chatGPTStatus.desktop_host_available ||
      loginInFlight.current
    )
      return
    loginInFlight.current = true
    setSigningIn(true)
    setActionError("")
    try {
      const status = await invokeDesktopRuntimeOperation<DesktopChatGPTStatus>(
        "integration.chatgpt-web.login",
        undefined,
        false,
        targetId,
        data?.connection_generation,
        data?.run_id
      )
      setChatGPTStatus(status)
      refresh()
    } catch (value) {
      setActionError(value instanceof Error ? value.message : String(value))
    } finally {
      loginInFlight.current = false
      setSigningIn(false)
    }
  }, [chatGPTStatus, connected, data, refresh, targetId])

  const runningChildren = useMemo(
    () => projectOpenAIChildren(data?.agents ?? [], data?.surfaces ?? [], []),
    [data]
  )
  useEffect(() => {
    if (!data) return
    const incarnation = `${data.target_id}/${data.connection_generation}/${data.run_id}`
    const changedRun = tabIncarnationRef.current !== incarnation
    if (changedRun) {
      tabIncarnationRef.current = incarnation
      setHidden([])
      setDismissedTabs([])
    }
    setRetainedTabs((previous) => {
      const known = new Map(
        (changedRun ? [] : previous).map((tab) => [tab.agent.id, tab])
      )
      for (const tab of runningChildren) known.set(tab.agent.id, tab)
      for (const agent of data.agents) {
        const old = known.get(agent.id)
        if (!old) continue
        const surface = data.surfaces.find(
          (item) =>
            item.owner === "managed_agent" &&
            item.agent_id === agent.id &&
            item.state === "acquired"
        )
        known.set(agent.id, {
          agent,
          surfaceId: surface?.surface_id ?? old.surfaceId,
          live: Boolean(surface && isExecutingOpenAIAgent(agent.state)),
        })
      }
      // Completed/failed agents may disappear from the live snapshot entirely.
      // Retain their tabs, but never keep a detached native surface alive.
      const present = new Set(data.agents.map((agent) => agent.id))
      const next = Array.from(known.values()).map((tab) =>
        present.has(tab.agent.id)
          ? tab
          : {
              ...tab,
              agent: isExecutingOpenAIAgent(tab.agent.state)
                ? { ...tab.agent, state: "released" }
                : tab.agent,
              live: false,
            }
      )
      return JSON.stringify(previous) === JSON.stringify(next) ? previous : next
    })
  }, [data, runningChildren])
  const children = retainedTabs.filter(
    (tab) =>
      !hidden.includes(tab.agent.id) && !dismissedTabs.includes(tab.agent.id)
  )
  const terminalTabs = children.filter((tab) =>
    isClosableAgent(tab.agent.state)
  )
  const current =
    children.find((child) => child.agent.id === selected) ?? children[0]
  const primary = data?.surfaces.find(
    (surface) =>
      surface.owner === "launcher_primary" && surface.state === "acquired"
  )
  const fanoutVisible = children.length > 0 && !collapsed && connected
  const hiddenRunning = runningChildren.filter(({ agent }) =>
    hidden.includes(agent.id)
  ).length
  const primaryId = primary?.surface_id
  const verifiedSurfaceReady = Boolean(
    chatGPTStatus?.desktop_profile_ready &&
    (chatGPTStatus.desktop_primary_attached || primaryId)
  )
  useEffect(() => {
    // The dedicated WebView2 data directory survives a Desktop reload, but
    // the native primary surface does not. Reacquire and verify the persisted
    // session once per bound runtime incarnation, without asking for login
    // again. Do not race an in-progress login that already owns a surface.
    const detached = !chatGPTStatus?.desktop_primary_attached && !primaryId
    const orphanedLogin = Boolean(
      chatGPTStatus?.desktop_primary_attached &&
      !chatGPTStatus.desktop_profile_ready &&
      chatGPTStatus.desktop_login_in_progress === false
    )
    if (
      !connected ||
      !data?.run_id ||
      data.target_id !== targetId ||
      !chatGPTStatus?.enabled ||
      !chatGPTStatus.desktop_host_available ||
      (!detached && !orphanedLogin) ||
      loginInFlight.current
    )
      return
    const attempt = `${targetId}/${data.connection_generation}/${data.run_id}`
    if (autoRestoreAttempted.current === attempt) return
    autoRestoreAttempted.current = attempt
    void login()
  }, [connected, data, chatGPTStatus, login, primaryId, targetId])
  const activeChildId =
    fanoutVisible && current?.live ? current.surfaceId : undefined
  const finishNativeResize = useCallback(() => {
    resizePhaseRef.current = "idle"
    resizePendingRef.current.clear()
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current)
      resizeFrameRef.current = null
    }
    if (resizeTimeoutRef.current !== null) {
      window.clearTimeout(resizeTimeoutRef.current)
      resizeTimeoutRef.current = null
    }
    setResizePhase("idle")
  }, [])

  const nativeSurfaceReady = useCallback(
    (surfaceId: string) => {
      if (resizePhaseRef.current !== "settling") return
      resizePendingRef.current.delete(surfaceId)
      if (resizePendingRef.current.size === 0) finishNativeResize()
    },
    [finishNativeResize]
  )

  const beginResize = useCallback(() => {
    if (resizePhaseRef.current !== "idle") return
    resizePhaseRef.current = "dragging"
    setResizePhase("dragging")
  }, [])

  const endResize = useCallback(() => {
    if (resizePhaseRef.current !== "dragging") return
    resizePhaseRef.current = "settling"
    resizePendingRef.current = new Set(
      [primaryId, activeChildId].filter((id): id is string => Boolean(id))
    )
    if (!connected || obscured || resizePendingRef.current.size === 0) {
      finishNativeResize()
      return
    }
    // Let react-resizable-panels commit the final layout before reattaching
    // the native children. DOM previews remain in place until both native
    // bounds and visibility commands acknowledge completion.
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null
      setResizePhase("settling")
      // Host detachment or a failed IPC must never leave previews stuck.
      resizeTimeoutRef.current = window.setTimeout(finishNativeResize, 2000)
    })
  }, [activeChildId, connected, finishNativeResize, obscured, primaryId])

  useEffect(() => {
    if (resizePhase !== "dragging") return
    window.addEventListener("pointerup", endResize)
    window.addEventListener("pointercancel", endResize)
    window.addEventListener("blur", endResize)
    return () => {
      window.removeEventListener("pointerup", endResize)
      window.removeEventListener("pointercancel", endResize)
      window.removeEventListener("blur", endResize)
    }
  }, [endResize, resizePhase])

  useEffect(() => {
    if (
      resizePhaseRef.current !== "idle" &&
      (!fanoutVisible || !connected || obscured)
    )
      finishNativeResize()
  }, [connected, fanoutVisible, finishNativeResize, obscured])

  useEffect(
    () => () => {
      if (resizeFrameRef.current !== null)
        window.cancelAnimationFrame(resizeFrameRef.current)
      if (resizeTimeoutRef.current !== null)
        window.clearTimeout(resizeTimeoutRef.current)
    },
    []
  )

  const cancelAgent = useCallback(
    async (agentId: string) => {
      // The projected native stream is authoritative for the active run.
      // Never allow an unbound WebView action to target a replacement runtime.
      if (
        !data?.run_id ||
        data.target_id !== targetId ||
        !connected ||
        !data.synchronized
      ) {
        setActionError("Runtime session changed; refresh the OpenAI workspace.")
        return
      }
      setActionError("")
      setCancelling(agentId)
      try {
        await invokeDesktopRuntimeOperation(
          "managed-agent.cancel",
          { agent_id: agentId },
          false,
          targetId,
          data.connection_generation,
          data.run_id
        )
        refresh()
      } catch (value) {
        setActionError(value instanceof Error ? value.message : String(value))
      } finally {
        setCancelling("")
      }
    },
    [refresh, data, targetId, connected]
  )

  return (
    <section
      aria-label="OpenAI Workspace"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
    >
      <DesktopPageHeaderActions>
        {connected &&
          chatGPTStatus?.desktop_host_available &&
          chatGPTStatus.enabled &&
          !chatGPTStatus.desktop_primary_attached &&
          !primaryId && (
            <Button
              size="sm"
              variant={
                chatGPTStatus.desktop_profile_ready ? "outline" : "default"
              }
              disabled={signingIn}
              onClick={() => void login()}
            >
              {signingIn ? <RefreshCw className="animate-spin" /> : <LogIn />}
              {signingIn
                ? chatGPTStatus.desktop_profile_ready
                  ? "Restoring ChatGPT session"
                  : "Checking ChatGPT sign-in"
                : chatGPTStatus.desktop_profile_ready
                  ? "Reopen ChatGPT"
                  : "Sign in to ChatGPT"}
            </Button>
          )}
        {connected && verifiedSurfaceReady && (
          <Badge variant="secondary" className="shrink-0 gap-1.5">
            <CircleCheck data-icon="inline-start" className="text-success" />
            <span className="hidden sm:inline">Connected</span>
          </Badge>
        )}
        {connected && primaryId && (
          <Button
            size="sm"
            variant="outline"
            aria-label="Show primary WebView"
            title="Show primary WebView without signing in again"
            disabled={obscured || resizePhase !== "idle"}
            onClick={() => setPrimaryRevealNonce((value) => value + 1)}
          >
            <Eye />
            <span className="hidden lg:inline">WebView</span>
          </Button>
        )}
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Refresh OpenAI workspace"
          title="Refresh OpenAI workspace"
          onClick={() => refresh()}
        >
          <RefreshCw />
        </Button>
        <DropdownMenu onOpenChange={setDetailsOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="OpenAI workspace details and actions"
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-64 min-w-64 bg-popover/95 backdrop-blur-xl"
          >
            <DropdownMenuLabel>Workspace status</DropdownMenuLabel>
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">ChatGPT</span>
              <span className="text-right font-medium whitespace-nowrap">
                {verifiedSurfaceReady
                  ? "Connected"
                  : chatGPTStatus?.desktop_primary_attached &&
                      !chatGPTStatus.desktop_profile_ready
                    ? "Verifying session"
                    : "Disconnected"}
              </span>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">
                Primary surface
              </span>
              <span className="text-right font-medium whitespace-nowrap">
                {primary ? "Attached" : "Not attached"}
              </span>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">
                Managed agents
              </span>
              <span className="text-right font-medium whitespace-nowrap">
                {children.length}
              </span>
            </div>
            {(hiddenRunning > 0 || children.length > 0) && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  {hiddenRunning > 0 && (
                    <DropdownMenuItem onSelect={() => setHidden([])}>
                      <EyeOff /> Show hidden agents ({hiddenRunning})
                    </DropdownMenuItem>
                  )}
                  {children.length > 0 && (
                    <DropdownMenuItem
                      onSelect={() => onCollapsedChange(!collapsed)}
                    >
                      {collapsed ? <PanelRightOpen /> : <PanelRightClose />}
                      {collapsed ? "Expand agents" : "Collapse agents"}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </DesktopPageHeaderActions>

      {!connected && (
        <Alert>
          <AlertDescription>
            Native surfaces unavailable while runtime is {phase}.
          </AlertDescription>
        </Alert>
      )}
      {connected &&
        (signingIn ||
          (chatGPTStatus?.desktop_primary_attached &&
            !chatGPTStatus.desktop_profile_ready)) && (
          <Alert>
            <AlertDescription>
              Complete sign-in in the primary Desktop WebView if prompted.
              CodeMCP checks the ChatGPT session automatically and saves the
              verified profile when authentication succeeds.
            </AlertDescription>
          </Alert>
        )}
      {connected && chatGPTStatus && !chatGPTStatus.desktop_host_available && (
        <Alert>
          <AlertDescription>
            A Desktop ChatGPT WebView host is not connected to this runtime.
            Attach the Windows Desktop client to the selected runtime to sign in
            here.
          </AlertDescription>
        </Alert>
      )}
      {connected && statusError && (
        <Alert variant="destructive">
          <AlertDescription>{statusError}</AlertDescription>
        </Alert>
      )}
      {(error || actionError || (data && !data.synchronized)) && (
        <Alert variant={error || actionError ? "destructive" : "default"}>
          <AlertDescription>
            {actionError ||
              error ||
              "Synchronizing native managed-agent state with the active runtime."}
          </AlertDescription>
        </Alert>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {fanoutVisible ? (
          <ResizablePanelGroup
            key={targetId}
            orientation="horizontal"
            id="desktop-openai-panels"
            defaultLayout={panels}
            onLayoutChanged={(_layout, meta) => {
              if (meta.isUserInteraction && meta.requestedLayout)
                onPanelsChange(meta.requestedLayout)
              if (meta.isUserInteraction) endResize()
            }}
          >
            <ResizablePanel
              id="primary"
              defaultSize="65%"
              minSize="40%"
              maxSize="80%"
            >
              <div className="flex h-full min-h-0 flex-col gap-2 pr-2">
                <div className="flex h-7 shrink-0 items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                    PRIMARY SESSION
                  </span>
                  <Badge variant="outline" className="font-normal">
                    ChatGPT
                  </Badge>
                </div>
                <NativeSurfaceRegion
                  surfaceId={primary?.surface_id}
                  label="Primary ChatGPT surface"
                  active={connected}
                  keepVisible
                  revealNonce={primaryRevealNonce}
                  obscured={
                    obscured || menuOccluded || resizePhase === "dragging"
                  }
                  resizePreview={resizePhase !== "idle"}
                  onNativeReady={nativeSurfaceReady}
                  emptyDescription={
                    chatGPTStatus?.desktop_host_available
                      ? chatGPTStatus.desktop_profile_ready
                        ? chatGPTStatus.desktop_primary_attached
                          ? "Connecting the authenticated Desktop WebView to this workspace."
                          : "Select Reopen ChatGPT above to restore the authenticated Desktop session."
                        : "Select Sign in to ChatGPT above to open this WebView and log in using its private Desktop profile."
                      : undefined
                  }
                />
              </div>
            </ResizablePanel>
            <ResizableHandle
              withHandle
              onPointerDownCapture={(event) => {
                if (event.button === 0) beginResize()
              }}
              onPointerUpCapture={endResize}
              onPointerCancelCapture={endResize}
            />
            <ResizablePanel
              id="fanout"
              defaultSize="35%"
              minSize="20%"
              maxSize="60%"
            >
              <div className="flex h-full min-h-0 flex-col gap-2 pl-2">
                <div className="flex h-7 shrink-0 items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                    MANAGED AGENTS
                  </span>
                  <div className="flex items-center gap-1">
                    <Badge variant="secondary">
                      {children.length} sessions
                    </Badge>
                    {terminalTabs.length > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label="Close all finished agents"
                        onClick={() =>
                          setDismissedTabs((old) => [
                            ...old,
                            ...terminalTabs.map(({ agent }) => agent.id),
                          ])
                        }
                      >
                        Close all
                      </Button>
                    )}
                  </div>
                </div>
                <ContextMenu onOpenChange={setTabMenuOpen}>
                  <ContextMenuTrigger asChild>
                    <div className="shrink-0">
                      <Tabs
                        value={current?.agent.id ?? ""}
                        onValueChange={setSelected}
                        className="gap-0"
                      >
                        <ScrollArea className="w-full">
                          <TabsList
                            variant="line"
                            className="w-max min-w-full justify-start"
                          >
                            {children.map(({ agent }) => (
                              <div
                                key={agent.id}
                                className="flex shrink-0 items-center"
                              >
                                <TabsTrigger
                                  value={agent.id}
                                  className="max-w-48"
                                  onContextMenu={() => setSelected(agent.id)}
                                  onClick={() => setSelected(agent.id)}
                                >
                                  <Bot data-icon="inline-start" />
                                  <span className="truncate">
                                    {agent.id.slice(-6)}
                                  </span>
                                  <span
                                    className={
                                      isExecutingOpenAIAgent(agent.state)
                                        ? "text-primary"
                                        : "text-muted-foreground"
                                    }
                                  >
                                    ●
                                  </span>
                                </TabsTrigger>
                                {isClosableAgent(agent.state) && (
                                  <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    aria-label={`Close agent ${agent.id}`}
                                    onClick={() =>
                                      setDismissedTabs((old) => [
                                        ...old,
                                        agent.id,
                                      ])
                                    }
                                  >
                                    <X />
                                  </Button>
                                )}
                              </div>
                            ))}
                          </TabsList>
                        </ScrollArea>
                      </Tabs>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuItem
                      disabled={!current}
                      onSelect={() =>
                        current &&
                        setHidden((old) => [...old, current.agent.id])
                      }
                    >
                      <EyeOff /> Hide selected tab
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
                {current && (
                  <div className="flex min-h-8 shrink-0 items-center gap-2">
                    <Badge variant="outline">{current.agent.state}</Badge>
                    <span className="truncate text-xs text-muted-foreground">
                      {current.agent.backend} · turn {current.agent.turn} ·{" "}
                      {current.agent.workspace_id}
                    </span>
                    <Button
                      variant="outline"
                      size="icon-sm"
                      className="ml-auto"
                      disabled={
                        !isExecutingOpenAIAgent(current.agent.state) ||
                        cancelling === current.agent.id
                      }
                      aria-label="Cancel selected agent"
                      onClick={() => void cancelAgent(current.agent.id)}
                    >
                      <Square />
                    </Button>
                  </div>
                )}
                {current?.live &&
                isExecutingOpenAIAgent(current.agent.state) ? (
                  <NativeSurfaceRegion
                    surfaceId={current.surfaceId}
                    label={"Managed agent " + current.agent.id + " surface"}
                    active={connected}
                    obscured={
                      obscured || menuOccluded || resizePhase === "dragging"
                    }
                    resizePreview={resizePhase !== "idle"}
                    onNativeReady={nativeSurfaceReady}
                  />
                ) : (
                  <Empty className="min-h-0 flex-1 border">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Bot />
                      </EmptyMedia>
                      <EmptyTitle>
                        {current?.agent.state ?? "Agent surface released"}
                      </EmptyTitle>
                      <EmptyDescription>
                        Agent execution remains inspectable. Its native
                        WebSurface has been released by the Go runtime.
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}
                {current && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="self-start"
                    onClick={() =>
                      void focusDesktopSurface(current.surfaceId).catch(
                        () => {}
                      )
                    }
                    disabled={
                      !current.live ||
                      !isExecutingOpenAIAgent(current.agent.state)
                    }
                  >
                    Focus agent <ArrowUpRight />
                  </Button>
                )}
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex h-7 shrink-0 items-center justify-between gap-2">
              <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                PRIMARY SESSION
              </span>
              <Badge variant="outline" className="font-normal">
                Native WebView
              </Badge>
            </div>
            <NativeSurfaceRegion
              surfaceId={primary?.surface_id}
              label="Primary ChatGPT surface"
              active={connected}
              keepVisible
              revealNonce={primaryRevealNonce}
              obscured={obscured || menuOccluded}
              emptyDescription={
                chatGPTStatus?.desktop_host_available
                  ? chatGPTStatus.desktop_profile_ready
                    ? chatGPTStatus.desktop_primary_attached
                      ? "Connecting the authenticated Desktop WebView to this workspace."
                      : "Select Reopen ChatGPT above to restore the authenticated Desktop session."
                    : "Select Sign in to ChatGPT above to open this WebView and log in using its private Desktop profile."
                  : undefined
              }
            />
          </div>
        )}
      </div>
    </section>
  )
}
