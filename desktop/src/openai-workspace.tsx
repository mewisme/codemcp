import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { GroupImperativeHandle } from "react-resizable-panels"
import { useTheme } from "@/components/layout/theme-provider"
import { useDesktopPresentation } from "./presentation/state"
import {
  commitOpenAIUserPanelLayout,
  constrainOpenAIExpandedPanels,
  MAX_OPENAI_FANOUT_PERCENT,
  MIN_OPENAI_PRIMARY_PERCENT,
} from "./openai/openai-panel-layout"
import { useDesktopCanvasWallpaper } from "./presentation/native-wallpaper"
import { NativeSurfaceRegion } from "./openai/native-surface-region"
import { useNativeSurfaceResize } from "./openai/use-native-resize"
import { useManagedAgentSurfacePresentation } from "./openai-managed-surface-presentation"
import {
  resolveWebViewCanvasEffect,
  shouldSyncCanvasToWebView,
} from "./presentation/webview-effect-sync"
import {
  Bot,
  CircleCheck,
  Eye,
  EyeOff,
  LogIn,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  TerminalSquare,
  Square,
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
  setDesktopSurfaceAppearance,
  setDesktopSurfaceCanvasWallpaper,
  setDesktopSurfaceCanvasEffect,
  setDesktopSurfaceSlashPrompts,
  takeDesktopSurfaceSlashPrompt,
  applyDesktopSurfaceSlashPrompt,
  type DesktopOpenAIState,
  type DesktopChatGPTStatus,
} from "./native"
import {
  isExecutingOpenAIAgent,
  projectOpenAIChildren,
  type ChildTab,
} from "./openai-projection"
import type { DesktopShellPhase } from "./runtime-shell"
import { DesktopPageHeaderActions } from "./shell/page-header-actions"
import { toast } from "sonner"
import type { ScopedPrompt } from "@/lib/api-types"
import { useStatusToast } from "./shell/use-status-toast"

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
  const panelGroupRef = useRef<GroupImperativeHandle | null>(null)
  const expandedPanelsRef = useRef(constrainOpenAIExpandedPanels(panels))
  useLayoutEffect(() => {
    expandedPanelsRef.current = constrainOpenAIExpandedPanels(panels)
  }, [panels])
  // Canvas sliders can emit changes faster than WebView2 IPC completes.
  // Serialize updates and discard queued snapshots after a newer change.
  const appearanceSequence = useRef<Promise<void>>(Promise.resolve())
  const appearanceGeneration = useRef(0)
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

  // Apply the same Canvas and OS appearance to all acquired agent surfaces,
  // even when an agent tab is collapsed or not currently selected.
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
  const webviewEffect = resolveWebViewCanvasEffect(preferences, effectiveEffect)
  useManagedAgentSurfacePresentation({
    connected,
    surfaceIdsKey: agentSurfaceKey,
    theme: theme === "system" ? (systemDark ? "dark" : "light") : theme,
    canvas: syncCanvas,
    transparency: preferences.surfaceTransparency,
    effect: webviewEffect,
    animate: canvasEffectActive,
    wallpaper: canvasWallpaper,
    incarnation: `${targetId}/${data?.connection_generation}/${data?.run_id}`,
  })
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
  const { resizePhase, beginResize, endResize, nativeSurfaceReady } =
    useNativeSurfaceResize({ primaryId, activeChildId, connected, obscured })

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
        {connected && verifiedSurfaceReady && (
          <Badge variant="secondary" className="shrink-0 gap-1.5">
            <CircleCheck data-icon="inline-start" className="text-success" />
            <span className="hidden sm:inline">Connected</span>
          </Badge>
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
              {connected && primaryId && (<DropdownMenuItem disabled={obscured || resizePhase !== "idle"} onSelect={() => setPrimaryRevealNonce((value) => value + 1)}>
                <Eye />
                Reveal primary WebView
              </DropdownMenuItem>)}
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
