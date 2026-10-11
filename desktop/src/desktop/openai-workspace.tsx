import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { GroupImperativeHandle } from "react-resizable-panels"
import { useTheme } from "@/components/layout/theme-provider"
import { useDesktopPresentation } from "./presentation/state"
import {
  commitOpenAIUserPanelLayout,
  constrainOpenAIExpandedPanels,
  MAX_OPENAI_FANOUT_PERCENT,
  MIN_OPENAI_PRIMARY_PERCENT,
} from "./openai-panel-layout"
import { useDesktopCanvasWallpaper } from "./presentation/native-wallpaper"
import {
  resolveWebViewCanvasEffect,
  shouldSyncCanvasToWebView,
} from "./presentation/webview-effect-sync"
import {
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
  TerminalSquare,
  Square,
  Sparkles,
  X,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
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
  invokeDesktopRuntimeOperation,
  readDesktopOpenAIState,
  setDesktopSurfaceBounds,
  reconcileDesktopSurfaceBounds,
  setDesktopSurfaceAppearance,
  setDesktopSurfaceColorScheme,
  setDesktopSurfaceCanvasWallpaper,
  setDesktopSurfaceCanvasEffect,
  setDesktopSurfaceSlashPrompts,
  takeDesktopSurfaceSlashPrompt,
  applyDesktopSurfaceSlashPrompt,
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
import { toast } from "sonner"
import type { ScopedPrompt } from "@/lib/api-types"
import { useStatusToast } from "./use-status-toast"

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
    let lastVisibilityRefresh = Date.now()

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
          if (cancelled || !shown || !wantedVisible || inFlight || queuedBounds) return
          const rect = node.getBoundingClientRect()
          if (rect.width < 1 || rect.height < 1 ||
              rect.bottom <= 0 || rect.right <= 0 ||
              rect.top >= window.innerHeight || rect.left >= window.innerWidth) return
          // The native WebView2 controller can lag or lose its size on owner
          // resize/reconnect without the React rectangle changing. Compare
          // real native bounds and repair only when they differ. Serialize
          // with the normal placement queue so an older watchdog cannot
          // overwrite a newer resize/visibility transition.
          const measured = {
            x: rect.left, y: rect.top, width: rect.width, height: rect.height,
          }
          inFlight = true
          void (async () => {
            try {
              await reconcileDesktopSurfaceBounds(surfaceId, measured)
              if (!cancelled && wantedVisible &&
                  Date.now() - lastVisibilityRefresh >= 6000) {
                await setNativeSurfaceVisibilityInOrder(surfaceId, true)
                lastVisibilityRefresh = Date.now()
              }
            } catch {
              // Retry normal bounds + visible application once the active
              // runtime has settled. Never reload the ChatGPT session.
              lastBounds = null
              shown = false
              retryAfter = Date.now() + 1000
            } finally {
              inFlight = false
              if (!cancelled && queuedBounds) void flush()
            }
          })()
        }, 2500)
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
      {surfaceId && (resizePreview || obscured) && (
        <div
          aria-hidden="true"
          data-native-resize-preview={resizePreview ? surfaceId : undefined}
          data-native-occlusion-preview={obscured && !resizePreview ? surfaceId : undefined}
          data-desktop-surface="glass"
          className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-lg border border-border/70 bg-card px-4 text-center text-muted-foreground"
        >
          {resizePreview && <GripVertical className="size-5 opacity-60" />}
          <span className="max-w-full truncate text-sm font-medium text-foreground">
            {label}
          </span>
          {resizePreview && <span className="text-xs">Release to resize WebView</span>}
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
  menuPresentationReady?: boolean
  onMenuOpenChange?: (open: boolean) => void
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
  menuPresentationReady = true,
  onMenuOpenChange,
  onPanelsChange,
  onCollapsedChange,
}: WorkspaceProps) {
  const { theme } = useTheme()
  const {
    preferences,
    effectiveEffect,
    active: canvasEffectActive,
  } = useDesktopPresentation()
  // Only Canvas needs opt-in; prefers-color-scheme is always synchronized,
  // irrespective of both Desktop display mode and this setting.
  const syncCanvas = shouldSyncCanvasToWebView(preferences)
  const canvasWallpaper = useDesktopCanvasWallpaper(
    syncCanvas,
    preferences.background,
    preferences.backgroundBlur
  )
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false
  )
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-color-scheme: dark)")
    if (!query) return
    const changed = () => setSystemDark(query.matches)
    query.addEventListener("change", changed)
    return () => query.removeEventListener("change", changed)
  }, [])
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
  const [wallpaperStatus, setWallpaperStatus] = useState<
    "pending" | "injected" | "retrying"
  >("pending")
  const [effectStatus, setEffectStatus] = useState<{
    key: string
    status: "pending" | "applied" | "retrying"
  }>({ key: "", status: "pending" })
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [promptScopeMenuOpen, setPromptScopeMenuOpen] = useState(false)
  const [promptWorkspaces, setPromptWorkspaces] = useState<
    { id: string; path: string }[]
  >([])
  const [promptWorkspaceId, setPromptWorkspaceId] = useState("")
  const promptScopeExplicit = useRef(false)
  const [promptDefinitions, setPromptDefinitions] = useState<ScopedPrompt[]>([])
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  // Native WebView2 children are composited above HTML portals. While a menu
  // overlaps their bounds, suspend the surface instead of rendering the menu
  // behind an opaque child window. Reactivate it when the menu closes.
  const menuOccluded = detailsOpen || tabMenuOpen || promptScopeMenuOpen
  useLayoutEffect(() => {
    onMenuOpenChange?.(menuOccluded)
    return () => onMenuOpenChange?.(false)
  }, [menuOccluded, onMenuOpenChange])
  const [resizePhase, setResizePhase] = useState<
    "idle" | "dragging" | "settling"
  >("idle")
  const resizePhaseRef = useRef<"idle" | "dragging" | "settling">("idle")
  const panelGroupRef = useRef<GroupImperativeHandle | null>(null)
  const expandedPanelsRef = useRef(constrainOpenAIExpandedPanels(panels))
  useLayoutEffect(() => {
    expandedPanelsRef.current = constrainOpenAIExpandedPanels(panels)
  }, [panels])
  const resizePendingRef = useRef(new Set<string>())
  const resizeFrameRef = useRef<number | null>(null)
  const resizeTimeoutRef = useRef<number | null>(null)
  // Canvas sliders can emit changes faster than WebView2 IPC completes.
  // Serialize updates and discard queued snapshots after a newer change.
  const appearanceSequence = useRef<Promise<void>>(Promise.resolve())
  const appearanceGeneration = useRef(0)
  // Independent chains keep theme changes ordered per agent, without
  // blocking primary Canvas updates or native wallpaper transfers.
  const agentThemeSequences = useRef(new Map<string, Promise<void>>())
  const tabIncarnationRef = useRef("")
  const loginInFlight = useRef(false)
  const autoRestore = useRef({ incarnation: "", attempts: 0, lastAttemptAt: 0 })

  useStatusToast({
    id: "desktop-openai-sign-in",
    level: "info",
    represented: Boolean(signingIn || chatGPTStatus?.desktop_primary_attached),
    message:
      connected &&
      (signingIn ||
        (chatGPTStatus?.desktop_primary_attached &&
          !chatGPTStatus.desktop_profile_ready))
        ? "Complete sign-in in the primary Desktop WebView if prompted. The verified profile is saved automatically."
        : null,
  })
  useStatusToast({
    id: "desktop-openai-status-error",
    message: connected ? statusError : null,
  })
  useStatusToast({
    id: "desktop-openai-state",
    level: actionError || error ? "error" : "info",
    message:
      connected &&
      (actionError ||
        error ||
        (data &&
          !data.synchronized &&
          "Synchronizing native managed-agent state with the active runtime.")),
  })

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

  const loginEnabled = chatGPTStatus?.enabled
  const loginHostAvailable = chatGPTStatus?.desktop_host_available
  const loginGeneration = data?.connection_generation
  const loginRunId = data?.run_id
  const login = useCallback(async () => {
    if (
      !connected ||
      !loginEnabled ||
      !loginHostAvailable ||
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
        loginGeneration,
        loginRunId
      )
      setChatGPTStatus(status)
      refresh()
    } catch (value) {
      setActionError(value instanceof Error ? value.message : String(value))
    } finally {
      loginInFlight.current = false
      setSigningIn(false)
    }
  }, [
    connected,
    loginEnabled,
    loginHostAvailable,
    loginGeneration,
    loginRunId,
    refresh,
    targetId,
  ])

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
      const activeSurfaces = new Map(
        data.surfaces
          .filter(
            (surface) =>
              surface.owner === "managed_agent" && surface.state === "acquired"
          )
          .map((surface) => [surface.agent_id, surface])
      )
      const known = new Map(
        (changedRun ? [] : previous).map((tab) => [tab.agent.id, tab])
      )
      for (const tab of runningChildren) known.set(tab.agent.id, tab)
      for (const agent of data.agents) {
        if (!known.has(agent.id)) continue
        const surface = activeSurfaces.get(agent.id)
        if (
          !surface ||
          (!isExecutingOpenAIAgent(agent.state) &&
            !isClosableAgent(agent.state))
        ) {
          known.delete(agent.id)
          continue
        }
        known.set(agent.id, {
          agent,
          surfaceId: surface.surface_id,
          live: isExecutingOpenAIAgent(agent.state),
        })
      }
      // Preserve a terminal tab only while the runtime still owns its native
      // surface. Once the surface is released (or the agent disappears), its
      // presentation history belongs in Agents, not the live WebView fanout.
      const present = new Set(data.agents.map((agent) => agent.id))
      const next = Array.from(known.values()).filter(
        (tab) => present.has(tab.agent.id) && activeSurfaces.has(tab.agent.id)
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
  const fanoutVisible = connected && !collapsed
  // Panel geometry is independent of managed-agent lifecycle. Keep the group
  // and divider mounted even when no child surface exists, so the user can
  // resize/collapse the empty pane and newly spawned agents inherit its layout.
  useEffect(() => {
    panelGroupRef.current?.setLayout(
      collapsed ? { primary: 100, fanout: 0 } : expandedPanelsRef.current
    )
  }, [collapsed])
  const hiddenRunning = runningChildren.filter(({ agent }) =>
    hidden.includes(agent.id)
  ).length
  const primaryId = primary?.surface_id

  // The primary composer receives only an exact allowlist of saved Prompt
  // names. The workspace override is selected explicitly in the header;
  // empty workspace ID means global-only, never a guessed workspace.
  useEffect(() => {
    if (!connected || !primaryId || !data?.synchronized) return
    let cancelled = false
    async function reload() {
      try {
        const items = await invokeDesktopRuntimeOperation<
          { id: string; path: string }[]
        >(
          "workspace.list",
          {},
          false,
          targetId,
          data?.connection_generation,
          data?.run_id
        )
        if (cancelled || !Array.isArray(items)) return
        const available = items.filter((item) => item.id && item.path)
        setPromptWorkspaces(available)
        setPromptWorkspaceId((current) => {
          if (promptScopeExplicit.current) {
            return !current || available.some((item) => item.id === current)
              ? current
              : ""
          }
          if (current && available.some((item) => item.id === current))
            return current
          const bound = primary?.workspace_id
          if (bound && available.some((item) => item.id === bound)) return bound
          return available.length === 1 ? available[0].id : ""
        })
      } catch {
        // Optional autocomplete does not interrupt native ChatGPT input.
      }
    }
    void reload()
    const interval = window.setInterval(() => void reload(), 30000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [
    connected,
    primaryId,
    primary?.workspace_id,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  useEffect(() => {
    if (!connected || !primaryId || !data?.synchronized) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) setPromptDefinitions([])
    })
    // Clear the prior workspace allowlist before changing scope.
    void setDesktopSurfaceSlashPrompts(primaryId, []).catch(() => {})
    async function reload() {
      try {
        const [items, inventory] = await Promise.all([
          invokeDesktopRuntimeOperation<ScopedPrompt[]>(
            "prompt.list",
            { workspace_id: promptWorkspaceId },
            false,
            targetId,
            data?.connection_generation,
            data?.run_id
          ),
          invokeDesktopRuntimeOperation<{ skills: { name: string }[] }>(
            "skill.inventory.list",
            {
              scope: promptWorkspaceId
                ? { workspace_id: promptWorkspaceId }
                : { global: true },
            },
            false,
            targetId,
            data?.connection_generation,
            data?.run_id
          ),
        ])
        if (
          cancelled ||
          !Array.isArray(items) ||
          !Array.isArray(inventory?.skills)
        )
          return
        // Built-in directives > Skills > workspace Prompts > global Prompts.
        const skills = new Set(inventory.skills.map((skill) => skill.name))
        const eligible = items.filter(
          (item) => !skills.has(item.definition?.name)
        )
        const names = Array.from(
          new Set(
            eligible
              .map((item) => item.definition?.name)
              .filter(
                (name): name is string =>
                  typeof name === "string" &&
                  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
              )
          )
        ).slice(0, 128)
        if (!primaryId || cancelled) return
        await setDesktopSurfaceSlashPrompts(primaryId, names)
        if (!cancelled) setPromptDefinitions(eligible)
      } catch {
        if (!cancelled) setPromptDefinitions([])
      }
    }
    void reload()
    const interval = window.setInterval(() => void reload(), 30000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      void setDesktopSurfaceSlashPrompts(primaryId, []).catch(() => {})
    }
  }, [
    connected,
    primaryId,
    promptWorkspaceId,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  useEffect(() => {
    if (!connected || !primaryId || !data?.synchronized) return
    let cancelled = false
    let pending = false
    const interval = window.setInterval(async () => {
      if (cancelled || pending) return
      pending = true
      let name = ""
      try {
        name = (await takeDesktopSurfaceSlashPrompt(primaryId)) ?? ""
        if (!name || cancelled) return
        // Never expand a stale name from a different workspace or native
        // built-in directive. The Go runtime remains the template renderer.
        if (!promptDefinitions.some((item) => item.definition?.name === name)) {
          await applyDesktopSurfaceSlashPrompt(primaryId, name, "")
          return
        }
        const result = await invokeDesktopRuntimeOperation<{
          messages: { role: string; content: { type: string; text: string } }[]
        }>(
          "prompt.get",
          {
            workspace_id: promptWorkspaceId,
            name,
            arguments: {},
          },
          false,
          targetId,
          data?.connection_generation,
          data?.run_id
        )
        const messages = result?.messages
        if (
          !Array.isArray(messages) ||
          messages.length !== 1 ||
          messages[0]?.role !== "user" ||
          messages[0]?.content?.type !== "text" ||
          !messages[0]?.content?.text?.trim()
        ) {
          throw new Error(
            "Only single-message text Prompts can expand in ChatGPT"
          )
        }
        if (cancelled) return
        const applied = await applyDesktopSurfaceSlashPrompt(
          primaryId,
          name,
          messages[0].content.text
        )
        if (!applied)
          toast.error("Composer changed before the Prompt could expand")
      } catch (error) {
        if (name && !cancelled) {
          await applyDesktopSurfaceSlashPrompt(primaryId, name, "").catch(
            () => {}
          )
          toast.error(`Cannot expand /${name}`, {
            description: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        pending = false
      }
    }, 350)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [
    connected,
    primaryId,
    promptWorkspaceId,
    promptDefinitions,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  // All acquired agent surfaces receive theme updates, including tabs that
  // are hidden, collapsed, or not currently selected in the fanout.
  const agentSurfaceKey = Array.from(
    new Set(
      (data?.surfaces ?? [])
        .filter(
          (surface) =>
            surface.owner === "managed_agent" && surface.state === "acquired"
        )
        .map((surface) => surface.surface_id)
    )
  )
    .sort()
    .join("|")
  useEffect(() => {
    if (!connected || !agentSurfaceKey) return
    const resolved =
      theme === "system" ? (systemDark ? "dark" : "light") : theme
    let disposed = false

    for (const surfaceId of agentSurfaceKey.split("|")) {
      const preceding =
        agentThemeSequences.current.get(surfaceId) ?? Promise.resolve()
      const job = preceding
        .catch(() => undefined)
        .then(async () => {
          for (let attempt = 0; attempt <= 12; attempt++) {
            if (disposed) return
            try {
              await setDesktopSurfaceColorScheme(surfaceId, resolved)
              return
            } catch {
              if (attempt === 12) return
              await new Promise<void>((resolve) =>
                window.setTimeout(resolve, 1000)
              )
            }
          }
        })
      agentThemeSequences.current.set(surfaceId, job)
      void job.finally(() => {
        if (agentThemeSequences.current.get(surfaceId) === job) {
          agentThemeSequences.current.delete(surfaceId)
        }
      })
    }

    return () => {
      disposed = true
    }
  }, [
    connected,
    agentSurfaceKey,
    theme,
    systemDark,
    data?.connection_generation,
    data?.run_id,
  ])
  useEffect(() => {
    const generation = ++appearanceGeneration.current
    if (!connected || !primaryId) return
    const resolved =
      theme === "system" ? (systemDark ? "dark" : "light") : theme
    const timer = window.setTimeout(() => {
      appearanceSequence.current = appearanceSequence.current
        .catch(() => undefined)
        .then(async () => {
          for (let attempt = 0; attempt <= 12; attempt++) {
            if (generation !== appearanceGeneration.current) return
            try {
              await setDesktopSurfaceAppearance(
                primaryId,
                resolved,
                syncCanvas,
                preferences.surfaceTransparency
              )
              return
            } catch {
              if (attempt === 12) return
              await new Promise<void>((resolve) =>
                window.setTimeout(resolve, 1000)
              )
            }
          }
        })
    }, 100)
    return () => {
      appearanceGeneration.current++
      window.clearTimeout(timer)
    }
  }, [
    connected,
    primaryId,
    theme,
    systemDark,
    syncCanvas,
    preferences.surfaceTransparency,
    primaryRevealNonce,
    chatGPTStatus?.authenticated,
    chatGPTStatus?.desktop_profile_ready,
    data?.connection_generation,
    data?.run_id,
  ])
  const webviewEffect = resolveWebViewCanvasEffect(preferences, effectiveEffect)
  const effectStatusKey = `${primaryId ?? ""}:${webviewEffect}:${canvasEffectActive}`
  const currentEffectStatus =
    effectStatus.key === effectStatusKey ? effectStatus.status : "pending"
  const effectGeneration = useRef(0)
  useEffect(() => {
    const generation = ++effectGeneration.current
    if (!connected || !primaryId) return
    let disposed = false
    // Serialize behind the Canvas on/off command. Never send effect scripts to
    // agent WebViews; the Rust host separately enforces primary-only access.
    appearanceSequence.current = appearanceSequence.current
      .catch(() => undefined)
      .then(async () => {
        for (let attempt = 0; attempt < 9; attempt++) {
          if (disposed || generation !== effectGeneration.current) return
          try {
            await setDesktopSurfaceCanvasEffect(
              primaryId,
              webviewEffect,
              canvasEffectActive
            )
            if (!disposed && generation === effectGeneration.current)
              setEffectStatus({ key: effectStatusKey, status: "applied" })
            return
          } catch {
            if (!disposed && generation === effectGeneration.current)
              setEffectStatus({ key: effectStatusKey, status: "retrying" })
            if (attempt === 8) return
            await new Promise<void>((resolve) =>
              window.setTimeout(resolve, 750)
            )
          }
        }
      })
    return () => {
      disposed = true
    }
  }, [
    connected,
    primaryId,
    webviewEffect,
    canvasEffectActive,
    effectStatusKey,
    data?.connection_generation,
    data?.run_id,
    primaryRevealNonce,
    chatGPTStatus?.authenticated,
  ])
  useEffect(() => {
    if (!connected || !primaryId || !canvasWallpaper || !syncCanvas) return
    let disposed = false
    // Schedule the status change outside the effect's synchronous setup; the
    // generation guard prevents it from clobbering a newer native transfer.
    queueMicrotask(() => {
      if (!disposed) setWallpaperStatus("pending")
    })
    let lastApplied = ""
    let imageSent = false

    const sync = () => {
      const element = Array.from(
        document.querySelectorAll<HTMLElement>("[data-native-surface]")
      ).find((node) => node.dataset.nativeSurface === primaryId)
      if (!element) return
      const bounds = element.getBoundingClientRect()
      if (bounds.width < 1 || bounds.height < 1) return
      const offsetX = Math.round((canvasWallpaper.left - bounds.left) * 10) / 10
      const offsetY = Math.round((canvasWallpaper.top - bounds.top) * 10) / 10
      const marker = `${offsetX}:${offsetY}:${canvasWallpaper.width}:${canvasWallpaper.height}`
      if (lastApplied === marker) return
      lastApplied = marker

      // Wallpaper IPC is queued behind appearance updates, including the
      // initial prefers-color-scheme emulation and native transparency.
      appearanceSequence.current = appearanceSequence.current
        .catch(() => undefined)
        .then(async () => {
          if (disposed) return
          try {
            await setDesktopSurfaceCanvasWallpaper(
              primaryId,
              imageSent ? "" : canvasWallpaper.image,
              canvasWallpaper.width,
              canvasWallpaper.height,
              offsetX,
              offsetY
            )
            imageSent = true
            setWallpaperStatus("injected")
          } catch {
            if (!disposed) {
              lastApplied = ""
              imageSent = false
              setWallpaperStatus("retrying")
            }
          }
        })
    }

    sync()
    const interval = window.setInterval(sync, 450)
    window.addEventListener("scroll", sync, true)
    window.addEventListener("resize", sync)
    return () => {
      disposed = true
      window.clearInterval(interval)
      window.removeEventListener("scroll", sync, true)
      window.removeEventListener("resize", sync)
    }
  }, [
    connected,
    primaryId,
    canvasWallpaper,
    syncCanvas,
    data?.connection_generation,
    primaryRevealNonce,
  ])
  const verifiedSurfaceReady = Boolean(
    chatGPTStatus?.desktop_profile_ready &&
    (chatGPTStatus.desktop_primary_attached || primaryId)
  )
  useEffect(() => {
    // The dedicated WebView2 data directory survives a Desktop reload, but
    // the native primary surface may disappear later in the same runtime.
    // Reacquire persisted sessions with bounded backoff, never reloading a
    // live WebView or racing an in-progress login that owns the surface.
    const detached = !chatGPTStatus?.desktop_primary_attached && !primaryId
    const orphanedLogin = Boolean(
      chatGPTStatus?.desktop_primary_attached &&
      !chatGPTStatus.desktop_profile_ready &&
      chatGPTStatus.desktop_login_in_progress === false
    )
    const incarnation = `${targetId}/${data?.connection_generation}/${data?.run_id}`
    if (autoRestore.current.incarnation !== incarnation) {
      autoRestore.current = { incarnation, attempts: 0, lastAttemptAt: 0 }
    }
    if (primaryId) {
      // A successful attachment must not consume recovery opportunities if
      // this same browser surface is released again later.
      autoRestore.current.attempts = 0
      autoRestore.current.lastAttemptAt = 0
    }
    if (
      !connected ||
      !data?.run_id ||
      data.target_id !== targetId ||
      !chatGPTStatus?.enabled ||
      !chatGPTStatus.desktop_host_available ||
      (!detached && !orphanedLogin)
    )
      return
    // An unverified profile may require an actual user sign-in. Open it once
    // automatically, but do not repeatedly relaunch an unfinished login.
    if (!chatGPTStatus.desktop_profile_ready && autoRestore.current.attempts > 0)
      return
    let cancelled = false
    let timer: number
    const schedule = () => {
      const { attempts, lastAttemptAt } = autoRestore.current
      const backoff = attempts === 0 ? 0 : Math.min(30000, 2000 * 2 ** Math.min(attempts - 1, 4))
      const delay = Math.max(0, lastAttemptAt + backoff - Date.now())
      timer = window.setTimeout(async () => {
        if (cancelled) return
        if (loginInFlight.current) {
          timer = window.setTimeout(schedule, 1000)
          return
        }
        autoRestore.current.attempts += 1
        autoRestore.current.lastAttemptAt = Date.now()
        await login()
        // Keep recovering an authenticated profile even if status polling
        // returns unchanged values after a failed native attachment.
        if (!cancelled && chatGPTStatus?.desktop_profile_ready) schedule()
      }, delay)
    }
    schedule()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    connected,
    data?.connection_generation,
    data?.run_id,
    data?.target_id,
    chatGPTStatus?.enabled,
    chatGPTStatus?.desktop_host_available,
    chatGPTStatus?.desktop_profile_ready,
    chatGPTStatus?.desktop_primary_attached,
    chatGPTStatus?.desktop_login_in_progress,
    login,
    primaryId,
    targetId,
  ])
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

  // This callback is shared by pointer listeners and the resize-panel props.
  // React Compiler cannot preserve the imperative WebView snapshot closure.
  // The explicit dependency list and native geometry tests remain authoritative.
  // eslint-disable-next-line react-hooks/preserve-manual-memoization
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
  // eslint-disable-next-line react-hooks/preserve-manual-memoization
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
    if (resizePhaseRef.current !== "idle" && (!connected || obscured))
      finishNativeResize()
  }, [connected, finishNativeResize, obscured])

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
        {connected && (
          <DropdownMenu
            open={promptScopeMenuOpen && menuPresentationReady}
            onOpenChange={setPromptScopeMenuOpen}
          >
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="outline"
                aria-label="Select Prompt workspace"
                title="Use /name followed by Space in the primary ChatGPT composer"
              >
                <TerminalSquare />
                <span className="hidden md:inline">
                  Prompts ·{" "}
                  {promptWorkspaceId
                    ? (promptWorkspaces
                        .find((item) => item.id === promptWorkspaceId)
                        ?.path.split("/")
                        .filter(Boolean)
                        .at(-1) ?? "Workspace")
                    : "Global"}
                </span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="max-h-80 w-72 overflow-y-auto"
            >
              <DropdownMenuLabel>Prompt expansion scope</DropdownMenuLabel>
              <div className="px-2 pb-2 text-xs text-muted-foreground">
                Type /c for suggestions, then /name and Space to insert.
                Workspace Prompts override global Prompts with the same name.
              </div>
              <DropdownMenuRadioGroup
                value={promptWorkspaceId}
                onValueChange={(value) => {
                  promptScopeExplicit.current = true
                  setPromptWorkspaceId(value)
                }}
              >
                <DropdownMenuRadioItem value="">
                  Global only
                </DropdownMenuRadioItem>
                {promptWorkspaces.map((item) => (
                  <DropdownMenuRadioItem key={item.id} value={item.id}>
                    <span className="truncate" title={item.path}>
                      {item.path}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <div className="px-2 py-1 text-xs text-muted-foreground">
                {promptDefinitions.length} available Prompts
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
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
        <DropdownMenu
          open={detailsOpen && menuPresentationReady}
          onOpenChange={setDetailsOpen}
        >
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
            {preferences.mode === "canvas" && (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
                <span className="truncate text-muted-foreground">
                  Canvas sync
                </span>
                <span className="text-right font-medium whitespace-nowrap">
                  {syncCanvas ? "On" : "Off"}
                </span>
              </div>
            )}
            {syncCanvas && (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
                <span className="truncate text-muted-foreground">
                  Canvas wallpaper
                </span>
                <span className="text-right font-medium whitespace-nowrap">
                  {!canvasWallpaper
                    ? "Preparing image"
                    : wallpaperStatus === "injected"
                      ? "Injected"
                      : wallpaperStatus === "retrying"
                        ? "Retrying"
                        : "Applying"}
                </span>
              </div>
            )}
            {syncCanvas && (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
                <span className="truncate text-muted-foreground">
                  Canvas effect sync
                </span>
                <span className="text-right font-medium whitespace-nowrap">
                  {webviewEffect === "none"
                    ? "Not supported or selected"
                    : currentEffectStatus === "applied"
                      ? canvasEffectActive
                        ? "Applied"
                        : "Paused"
                      : currentEffectStatus === "retrying"
                        ? "Retrying"
                        : "Applying"}
                </span>
              </div>
            )}
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">
                Managed agents
              </span>
              <span className="text-right font-medium whitespace-nowrap">
                {children.length}
              </span>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {hiddenRunning > 0 && (
                <DropdownMenuItem onSelect={() => setHidden([])}>
                  <EyeOff /> Show hidden agents ({hiddenRunning})
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => onCollapsedChange(!collapsed)}>
                {collapsed ? <PanelRightOpen /> : <PanelRightClose />}
                {collapsed ? "Expand agents" : "Collapse agents"}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </DesktopPageHeaderActions>

      <div className="flex min-h-0 flex-1 flex-col">
        <ResizablePanelGroup
          key={targetId}
          orientation="horizontal"
          id="desktop-openai-panels"
          groupRef={panelGroupRef}
          defaultLayout={
            collapsed
              ? { primary: 100, fanout: 0 }
              : constrainOpenAIExpandedPanels(panels)
          }
          onLayoutChanged={(layout, meta) => {
            if (!meta.isUserInteraction) return
            commitOpenAIUserPanelLayout(
              layout,
              collapsed,
              onPanelsChange,
              onCollapsedChange
            )
            endResize()
          }}
        >
          <ResizablePanel
            id="primary"
            defaultSize={`${MIN_OPENAI_PRIMARY_PERCENT}%`}
            minSize={`${MIN_OPENAI_PRIMARY_PERCENT}%`}
            maxSize="100%"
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
                  connected &&
                  chatGPTStatus &&
                  !chatGPTStatus.desktop_host_available
                    ? "No Desktop ChatGPT WebView host is attached to this runtime. Connect a supported Desktop client to sign in here."
                    : chatGPTStatus?.desktop_host_available
                      ? chatGPTStatus.desktop_profile_ready
                        ? chatGPTStatus.desktop_primary_attached
                          ? "Connecting the authenticated Desktop WebView to this workspace."
                          : "Restoring the authenticated Desktop WebView automatically."
                        : "Select Sign in to ChatGPT above to open this WebView and log in using its private Desktop profile."
                      : undefined
                }
              />
            </div>
          </ResizablePanel>
          <ResizableHandle
            withHandle
            aria-label="Resize managed agents pane"
            className={collapsed ? "w-1" : undefined}
            onPointerDownCapture={(event) => {
              if (event.button === 0) beginResize()
            }}
            onPointerUpCapture={endResize}
            onPointerCancelCapture={endResize}
          />
          <ResizablePanel
            id="fanout"
            defaultSize={`${MAX_OPENAI_FANOUT_PERCENT}%`}
            minSize="20%"
            maxSize={`${MAX_OPENAI_FANOUT_PERCENT}%`}
            collapsible
            collapsedSize="0%"
            collapsedThreshold="8%"
          >
            <div className="flex h-full min-h-0 flex-col gap-2 pl-2">
              <div className="flex h-7 shrink-0 items-center justify-between gap-2">
                <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                  MANAGED AGENTS
                </span>
                <div className="flex items-center gap-1">
                  <Badge variant="secondary">{children.length} sessions</Badge>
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
              <ContextMenu
                open={tabMenuOpen && menuPresentationReady}
                onOpenChange={setTabMenuOpen}
              >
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
                                className="max-w-48 min-w-0"
                                onContextMenu={() => setSelected(agent.id)}
                                onClick={() => setSelected(agent.id)}
                              >
                                <Bot data-icon="inline-start" />
                                <span
                                  className="min-w-0 truncate"
                                  title={agent.title?.trim() || agent.id}
                                >
                                  {agent.title?.trim() || agent.id.slice(-6)}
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
                      current && setHidden((old) => [...old, current.agent.id])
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
              {fanoutVisible &&
              current?.live &&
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
                      {current?.agent.state ?? "No managed agents"}
                    </EmptyTitle>
                    <EmptyDescription>
                      {current
                        ? "Agent execution remains inspectable. Its native WebSurface has been released by the Go runtime."
                        : "Spawn an agent to view its ChatGPT session here."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </section>
  )
}
