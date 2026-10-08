import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUpRight,
  Bot,
  CircleDot,
  EyeOff,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Square,
  Sparkles,
} from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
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
import { Toggle } from "@/components/ui/toggle"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"

import {
  focusDesktopSurface,
  invokeDesktopRuntimeOperation,
  readDesktopOpenAIState,
  setDesktopSurfaceBounds,
  setDesktopSurfaceVisible,
  type DesktopOpenAIState,
} from "./native"
import { projectOpenAIChildren } from "./openai-projection"
import type { DesktopShellPhase } from "./runtime-shell"

const terminalStates = new Set([
  "completed",
  "partial",
  "blocked",
  "cancelled",
  "failed",
  "expired",
])

function useOpenAIState(connected: boolean, targetId: string) {
  const [data, setData] = useState<DesktopOpenAIState | null>(null)
  const [error, setError] = useState("")
  const [known, setKnown] = useState<Record<string, string>>({})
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
          setKnown((old) => {
            const available = new Set(state.agents.map((agent) => agent.id))
            const next = Object.fromEntries(
              Object.entries(old).filter(([id]) => available.has(id))
            )
            for (const surface of state.surfaces) {
              if (
                surface.owner === "managed_agent" &&
                surface.state === "acquired" &&
                available.has(surface.agent_id)
              ) {
                next[surface.agent_id] = surface.surface_id
              }
            }
            return next
          })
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
    known,
  }
}

// WebViews are native children, not React DOM descendants. This rectangle is intentionally empty.
function NativeSurfaceRegion({
  surfaceId,
  active,
  obscured,
  label,
}: {
  surfaceId?: string
  active: boolean
  obscured: boolean
  label: string
}) {
  const element = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = element.current
    if (!surfaceId || !node || !active || obscured) return
    let cancelled = false
    const sync = () => {
      if (cancelled) return
      const rect = node.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) {
        void setDesktopSurfaceVisible(surfaceId, false).catch(() => {})
        return
      }
      void setDesktopSurfaceBounds(surfaceId, {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      })
        .then(() => {
          if (!cancelled) return setDesktopSurfaceVisible(surfaceId, true)
        })
        .catch(() => {})
    }
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    window.addEventListener("resize", sync)
    window.addEventListener("scroll", sync, true)
    sync()
    return () => {
      cancelled = true
      observer.disconnect()
      window.removeEventListener("resize", sync)
      window.removeEventListener("scroll", sync, true)
      void setDesktopSurfaceVisible(surfaceId, false).catch(() => {})
    }
  }, [surfaceId, active, obscured])

  return (
    <div
      ref={element}
      data-native-surface={surfaceId ?? "unattached"}
      aria-label={label}
      className="relative min-h-0 flex-1 overflow-hidden rounded-lg border bg-background shadow-xs"
    >
      {!surfaceId && (
        <Empty className="h-full min-h-[15rem] border-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Sparkles />
            </EmptyMedia>
            <EmptyTitle>Native ChatGPT surface unavailable</EmptyTitle>
            <EmptyDescription>
              Attach a supported Desktop runtime and complete ChatGPT setup.
              Native surfaces are created by the Go runtime.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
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
  const { data, error, refresh, known } = useOpenAIState(connected, targetId)
  const [selected, setSelected] = useState("")
  const [hidden, setHidden] = useState<string[]>([])
  const [cancelling, setCancelling] = useState("")
  const [actionError, setActionError] = useState("")
  const [contextOpen, setContextOpen] = useState(false)
  const visibility = useRef<string[]>([])

  const children = useMemo(
    () =>
      projectOpenAIChildren(
        data?.agents ?? [],
        data?.surfaces ?? [],
        known,
        hidden
      ),
    [data, known, hidden]
  )
  const current =
    children.find((child) => child.agent.id === selected) ?? children[0]
  const primary = data?.surfaces.find(
    (surface) =>
      surface.owner === "launcher_primary" && surface.state === "acquired"
  )
  const fanoutVisible = children.length > 0 && !collapsed && connected
  const primaryId = primary?.surface_id
  const activeChildId =
    fanoutVisible && current?.live ? current.surfaceId : undefined
  const visibleSurfaces = useMemo(
    () =>
      connected && !obscured && !contextOpen
        ? [
            ...(primaryId ? [primaryId] : []),
            ...(activeChildId ? [activeChildId] : []),
          ]
        : [],
    [connected, obscured, contextOpen, primaryId, activeChildId]
  )

  useEffect(() => {
    const previous = visibility.current
    visibility.current = visibleSurfaces
    for (const id of previous) {
      if (!visibleSurfaces.includes(id))
        void setDesktopSurfaceVisible(id, false).catch(() => {})
    }
    return () => {
      for (const id of visibleSurfaces)
        void setDesktopSurfaceVisible(id, false).catch(() => {})
    }
  }, [visibleSurfaces])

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
      className="flex h-[calc(100svh-8.5rem)] min-h-[26rem] flex-col gap-3"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b pb-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-background">
          <Sparkles className="size-4 text-foreground" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className="text-base font-semibold tracking-tight">ChatGPT</h1>
          <p className="truncate text-xs text-muted-foreground">
            Persistent native session · managed-agent fanout
          </p>
        </div>
        <Badge variant={primary ? "secondary" : "outline"}>
          <CircleDot data-icon="inline-start" />
          {primary ? "Surface attached" : "Not attached"}
        </Badge>
        <Badge variant="outline" className="hidden sm:inline-flex">
          {children.length} managed agents
        </Badge>
        <div className="ml-auto flex items-center gap-1">
          {hidden.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setHidden([])}>
              Show hidden ({hidden.length})
            </Button>
          )}
          {children.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Toggle
                  size="sm"
                  variant="outline"
                  pressed={!collapsed}
                  onPressedChange={(pressed) => onCollapsedChange(!pressed)}
                  aria-label={
                    collapsed ? "Expand agent panel" : "Collapse agent panel"
                  }
                >
                  {collapsed ? <PanelRightOpen /> : <PanelRightClose />}
                </Toggle>
              </TooltipTrigger>
              <TooltipContent>
                {collapsed ? "Expand agents" : "Collapse agents"}
              </TooltipContent>
            </Tooltip>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Refresh OpenAI workspace"
            onClick={() => refresh()}
          >
            <RefreshCw />
          </Button>
        </div>
      </div>

      {!connected && (
        <Alert>
          <AlertDescription>
            Native surfaces unavailable while runtime is {phase}.
          </AlertDescription>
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
                  obscured={obscured || contextOpen}
                />
              </div>
            </ResizablePanel>
            <ResizableHandle withHandle />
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
                  <Badge variant="secondary">{children.length} sessions</Badge>
                </div>
                <ContextMenu onOpenChange={setContextOpen}>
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
                              <TabsTrigger
                                key={agent.id}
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
                                    terminalStates.has(agent.state)
                                      ? "text-muted-foreground"
                                      : "text-primary"
                                  }
                                >
                                  ●
                                </span>
                              </TabsTrigger>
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
                    {!terminalStates.has(current.agent.state) && (
                      <Button
                        variant="outline"
                        size="icon-sm"
                        className="ml-auto"
                        disabled={cancelling === current.agent.id}
                        aria-label="Cancel selected agent"
                        onClick={() => void cancelAgent(current.agent.id)}
                      >
                        <Square />
                      </Button>
                    )}
                  </div>
                )}
                {current?.live ? (
                  <NativeSurfaceRegion
                    surfaceId={current.surfaceId}
                    label={"Managed agent " + current.agent.id + " surface"}
                    active={connected}
                    obscured={obscured || contextOpen}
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
                    disabled={!current.live}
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
              obscured={obscured || contextOpen}
            />
          </div>
        )}
      </div>
    </section>
  )
}
