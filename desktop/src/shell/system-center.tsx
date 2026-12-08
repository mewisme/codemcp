import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  Circle,
  ClipboardCopy,
  Code2,
  Laptop,
  LoaderCircle,
  MonitorCog,
  Moon,
  Palette,
  RefreshCw,
  Server,
  Settings2,
  Sun,
  Wrench,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { LifecycleTimeline } from "@/components/display/lifecycle-timeline"
import { StatusBadge } from "@/components/display/status-badge"
import { statusToneColorClasses } from "@/components/display/status-badge-tone"
import { useTheme } from "@/components/layout/theme-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { formatUserTime } from "@/lib/user-time"
import { cn } from "@/lib/utils"
import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"

import { useDesktopDeveloperMode } from "../lifecycle/developer-mode"
import { DesktopNotificationSettings } from "../lifecycle/notification-settings"
import {
  componentState,
  componentStateLabel,
  componentTitle,
  runtimeComponents,
} from "../operator/runtime-components-model"
import { useRuntimeComponentObservation } from "../operator/runtime-components-presentation"
import { useDesktopDevRestartStatus } from "../operator/use-dev-restart-status"
import { DesktopPresentationControls } from "../presentation/controls"
import { useDesktopPresentation } from "../presentation/state"
import { phaseLabel } from "./navigation-model"
import { operationReceipts } from "./operation-center-model"
import {
  type SystemStatusItem,
  systemStatusItems,
  systemStatusSummary,
} from "./system-status-model"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

type Section = "overview" | "services" | "activity" | "tools"

function ItemIcon({ item }: { item: SystemStatusItem }) {
  const Icon =
    item.id === "runtime"
      ? Server
      : item.id === "tunnel"
        ? Activity
        : item.id === "dev-restart"
          ? Wrench
          : Circle
  return (
    <Icon
      className="size-4 shrink-0 text-muted-foreground"
      aria-hidden="true"
    />
  )
}

function SystemRow({ item }: { item: SystemStatusItem }) {
  return (
    <div
      className="flex min-w-0 items-center gap-2.5 border-b py-2.5 last:border-b-0"
      data-system-status-item={item.id}
      data-status-source={item.source}
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
        <ItemIcon item={item} />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium">{item.title}</p>
        <p
          className="truncate text-xs text-muted-foreground"
          title={item.detail}
        >
          {item.detail}
        </p>
      </div>
      <StatusBadge tone={item.tone} className="shrink-0 text-xs">
        {item.label}
      </StatusBadge>
    </div>
  )
}

function SystemThemeToggle() {
  const { theme, setTheme } = useTheme()
  return (
    <ToggleGroup
      type="single"
      value={theme}
      onValueChange={(next) => {
        if (next === "light" || next === "dark" || next === "system")
          setTheme(next)
      }}
      variant="outline"
      size="sm"
      spacing={0}
      aria-label="Desktop theme"
      className="grid w-full grid-cols-3"
    >
      <ToggleGroupItem
        value="light"
        aria-label="Light theme"
        className="w-full min-w-0"
      >
        <Sun data-icon="inline-start" /> Light
      </ToggleGroupItem>
      <ToggleGroupItem
        value="dark"
        aria-label="Dark theme"
        className="w-full min-w-0"
      >
        <Moon data-icon="inline-start" /> Dark
      </ToggleGroupItem>
      <ToggleGroupItem
        value="system"
        aria-label="System theme"
        className="w-full min-w-0"
      >
        <Laptop data-icon="inline-start" /> System
      </ToggleGroupItem>
    </ToggleGroup>
  )
}

/** One compact global-status entry point, independent of service count. */
export function DesktopSystemCenter({
  phase,
  target,
  statusRunId,
  statusGeneration,
  tunnel,
  open,
  onOpenChange,
  compact = false,
  developerModeEnabled,
  onRefresh,
  onOpenRuntime,
  onOpenActivity,
  onOpenAppearance,
  onOpenDeveloper,
}: {
  phase: DesktopShellPhase
  target: RuntimeTargetView | null
  statusRunId?: string
  statusGeneration?: number
  tunnel: TunnelReconnectModel
  open: boolean
  onOpenChange: (open: boolean) => void
  compact?: boolean
  developerModeEnabled: boolean
  onRefresh: () => void
  onOpenRuntime: () => void
  onOpenActivity: () => void
  onOpenAppearance: () => void
  onOpenDeveloper: () => void
}) {
  const { preferences } = useDesktopPresentation()
  const { profile: developerProfile } = useDesktopDeveloperMode()
  const { status: restart } = useDesktopDevRestartStatus(
    undefined,
    developerModeEnabled
  )
  const canonical = useRuntimeStatusSnapshot()
  const lastObserved = useRuntimeComponentObservation(canonical)
  const currentComponents =
    phase !== "disconnected" &&
    phase !== "connecting" &&
    phase !== "reconnecting" &&
    phase !== "discovering" &&
    canonical.phase === "ready" &&
    Boolean(target?.target_id && statusRunId) &&
    canonical.targetId === target?.target_id &&
    canonical.runId === statusRunId &&
    statusGeneration !== undefined &&
    canonical.switchGeneration === statusGeneration
  const [tab, setTab] = useState<Section>("overview")
  const [compactWindow, setCompactWindow] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return
    const media = window.matchMedia("(max-width: 580px), (max-height: 480px)")
    const sync = () => setCompactWindow(media.matches)
    sync()
    media.addEventListener?.("change", sync)
    return () => media.removeEventListener?.("change", sync)
  }, [])
  const [inspectedComponentId, setInspectedComponentId] = useState<
    string | null
  >(null)
  const [quickNotificationsOpen, setQuickNotificationsOpen] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const componentReturnRef = useRef<string | null>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const componentRows = useMemo(
    () =>
      lastObserved &&
      Boolean(target?.target_id && statusRunId) &&
      lastObserved.targetId === target?.target_id &&
      lastObserved.runId === statusRunId &&
      statusGeneration !== undefined &&
      lastObserved.switchGeneration === statusGeneration
        ? runtimeComponents(lastObserved)
        : [],
    [lastObserved, target?.target_id, statusRunId, statusGeneration]
  )
  const verifiedCount = currentComponents
    ? componentRows.filter((component) => componentState(component) === "ready")
        .length
    : null
  const inspectedComponent = inspectedComponentId
    ? componentRows.find((component) => component.id === inspectedComponentId)
    : null
  const selectTab = (next: Section) => {
    setInspectedComponentId(null)
    setTab(next)
    const viewport = scrollRef.current?.querySelector<HTMLElement>(
      "[data-slot='scroll-area-viewport']"
    )
    if (viewport) viewport.scrollTop = 0
  }
  const inspectComponent = (id: string) => {
    componentReturnRef.current = id
    setInspectedComponentId(id)
    const viewport = scrollRef.current?.querySelector<HTMLElement>(
      "[data-slot='scroll-area-viewport']"
    )
    if (viewport) viewport.scrollTop = 0
  }
  const backToComponents = () => {
    setInspectedComponentId(null)
    // The list row is remounted when the detail closes: look it up again.
    requestAnimationFrame(() =>
      Array.from(
        scrollRef.current?.querySelectorAll<HTMLButtonElement>(
          "[data-system-center-component]"
        ) ?? []
      )
        .find(
          (row) =>
            row.getAttribute("data-system-center-component") ===
            componentReturnRef.current
        )
        ?.focus()
    )
  }
  useEffect(() => {
    if (open && inspectedComponent) backRef.current?.focus()
  }, [open, inspectedComponent])
  const items = useMemo(
    () =>
      systemStatusItems({
        phase,
        target,
        tunnel,
        restart,
        canonical: currentComponents
          ? canonical
          : { ...canonical, phase: "stale" },
        expectedRunId: statusRunId,
        expectedGeneration: statusGeneration,
        developerModeEnabled,
      }),
    [
      phase,
      target,
      tunnel,
      restart,
      canonical,
      developerModeEnabled,
      statusRunId,
      statusGeneration,
      currentComponents,
    ]
  )
  const summary = useMemo(() => systemStatusSummary(items), [items])
  const services = items.filter((item) => item.group === "services")
  const activity = items.filter((item) => item.group === "activity")
  const operations = operationReceipts(
    currentComponents ? canonical : { ...canonical, phase: "stale" },
    target?.target_id,
    restart,
    tunnel,
    developerModeEnabled
  )
  const issues = items.filter(
    (item) =>
      item.priority === 3 || item.priority === 2 || item.label === "Unknown"
  )
  const selected = (callback: () => void) => {
    onOpenChange(false)
    callback()
  }
  const indicator = summary.issues ? (
    <AlertCircle aria-hidden="true" />
  ) : summary.active ? (
    <LoaderCircle className="animate-spin" aria-hidden="true" />
  ) : summary.tone === "neutral" ? (
    <Circle aria-hidden="true" />
  ) : (
    <CheckCircle2 aria-hidden="true" />
  )

  const trigger = (
    <Tooltip>
      <TooltipTrigger asChild>
        {compactWindow ? (
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size={compact ? "icon-sm" : "sm"}
              aria-label={`System Center: ${summary.label}`}
              aria-expanded={open}
              data-desktop-system-center-trigger
              data-status-tone={summary.tone}
              className={cn(
                "gap-1.5",
                statusToneColorClasses[summary.tone].text,
                compact && "[&_svg]:size-3.5!",
                !compact && "px-1.5"
              )}
            >
              {indicator}
              {!compact && (
                <span className="max-w-36 truncate">
                  System · {summary.label}
                </span>
              )}
            </Button>
          </DialogTrigger>
        ) : (
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size={compact ? "icon-sm" : "sm"}
              aria-label={`System Center: ${summary.label}`}
              aria-expanded={open}
              data-desktop-system-center-trigger
              data-status-tone={summary.tone}
              className={cn(
                "gap-1.5",
                statusToneColorClasses[summary.tone].text,
                compact && "[&_svg]:size-3.5!",
                !compact && "px-1.5"
              )}
            >
              {indicator}
              {!compact && (
                <span className="max-w-36 truncate">
                  System · {summary.label}
                </span>
              )}
            </Button>
          </PopoverTrigger>
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        System Center · {summary.label} · {items.length} statuses
      </TooltipContent>
    </Tooltip>
  )
  const content = (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-3">
        <div>
          <p className="text-sm font-semibold">System Center</p>
          <p className="text-xs text-muted-foreground">
            Desktop & selected runtime
          </p>
        </div>
        <StatusBadge tone={summary.tone}>{summary.label}</StatusBadge>
      </div>
      <Tabs
        value={tab}
        onValueChange={(value) => selectTab(value as Section)}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden"
      >
        <div className="w-full shrink-0 border-b">
          <TabsList
            variant="line"
            aria-label="System Center sections"
            className="h-auto! min-h-10 w-full flex-wrap gap-x-2 gap-y-0 px-3"
          >
            <TabsTrigger className="h-9" value="overview">
              Overview
            </TabsTrigger>
            <TabsTrigger className="h-9" value="services">
              Services
            </TabsTrigger>
            <TabsTrigger className="h-9" value="activity">
              Activity
            </TabsTrigger>
            <TabsTrigger className="h-9" value="tools">
              Tools
            </TabsTrigger>
          </TabsList>
        </div>
        <ScrollArea
          ref={scrollRef}
          className="h-0 min-h-0 w-full min-w-0 flex-1 overflow-hidden"
          data-desktop-system-center-scroll
        >
          <TabsContent value="overview" className="m-0 min-w-0 px-3 py-2">
            <div className="my-1 flex items-center justify-between gap-2 rounded-lg border bg-muted/30 p-3">
              <div>
                <p className="text-xs font-semibold">
                  {summary.issues
                    ? `${summary.issues} status item${summary.issues === 1 ? "" : "s"} need attention`
                    : summary.active
                      ? "System operation in progress"
                      : summary.label === "Unknown"
                        ? "Go health is not yet verified"
                        : "System is operational"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {target?.name || "No selected runtime"} · {phaseLabel(phase)}
                </p>
              </div>
              <Badge variant="secondary">
                {verifiedCount !== null
                  ? `${verifiedCount} / ${componentRows.length} verified ready`
                  : "Component health unobserved"}
              </Badge>
            </div>
            {issues.length > 0 && (
              <div
                aria-label="Issue Center"
                className="mt-2 rounded-lg border p-2"
              >
                <div className="flex items-center justify-between gap-2 px-1 py-1">
                  <p className="text-xs font-semibold">Issue Center</p>
                  <Badge variant="secondary">{issues.length}</Badge>
                </div>
                {issues.slice(0, 6).map((item) => (
                  <SystemRow key={item.id} item={item} />
                ))}
                {issues.length > 6 && (
                  <p className="text-xs text-muted-foreground">
                    Additional issues are available under Services.
                  </p>
                )}
              </div>
            )}
            {items
              .filter(
                (item) =>
                  item.id === "runtime" ||
                  item.id === "tunnel" ||
                  (developerModeEnabled && item.id === "dev-restart")
              )
              .filter((item) => !issues.some((issue) => issue.id === item.id))
              .map((item) => (
                <SystemRow key={item.id} item={item} />
              ))}
            {items.length > 3 && (
              <Button
                variant="ghost"
                size="sm"
                className="mt-2 w-full justify-between"
                onClick={() => selectTab("services")}
              >
                View component readiness <ArrowUpRight data-icon="inline-end" />
              </Button>
            )}
          </TabsContent>
          <TabsContent value="services" className="m-0 min-w-0 px-3 py-2">
            {inspectedComponent ? (
              <section
                aria-label={`Component details: ${componentTitle(inspectedComponent)}`}
                data-system-center-component-detail
                className="flex min-w-0 flex-col gap-3 py-1"
              >
                <div className="flex items-center gap-2 border-b pb-3">
                  <Button
                    type="button"
                    ref={backRef}
                    variant="ghost"
                    size="sm"
                    onClick={backToComponents}
                    aria-label="Back to components"
                  >
                    <ArrowLeft data-icon="inline-start" /> Back
                  </Button>
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold">
                    {componentTitle(inspectedComponent)}
                  </span>
                  <StatusBadge
                    tone={
                      !currentComponents
                        ? "neutral"
                        : componentState(inspectedComponent) === "ready"
                          ? "success"
                          : componentState(inspectedComponent) === "failed"
                            ? "error"
                            : "neutral"
                    }
                  >
                    {currentComponents
                      ? componentStateLabel(componentState(inspectedComponent))
                      : "Stale"}
                  </StatusBadge>
                </div>
                <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
                  <dt className="text-muted-foreground">Target</dt>
                  <dd className="break-all">{inspectedComponent.id}</dd>
                  <dt className="text-muted-foreground">Owner</dt>
                  <dd className="break-all">{inspectedComponent.owner}</dd>
                  <dt className="text-muted-foreground">Phase</dt>
                  <dd>{inspectedComponent.phase}</dd>
                  <dt className="text-muted-foreground">Health</dt>
                  <dd>
                    {inspectedComponent.health}
                    {inspectedComponent.stale ? " · Stale" : ""}
                  </dd>
                  <dt className="text-muted-foreground">Configured</dt>
                  <dd>
                    {inspectedComponent.configured === null
                      ? "Unknown"
                      : inspectedComponent.configured
                        ? "Yes"
                        : "No"}
                  </dd>
                  <dt className="text-muted-foreground">Revision</dt>
                  <dd>{inspectedComponent.revision}</dd>
                  <dt className="text-muted-foreground">Observed</dt>
                  <dd>
                    {formatUserTime(inspectedComponent.observed_at, {
                      variant: "timeWithSeconds",
                    })}
                  </dd>
                  {inspectedComponent.operation_id && (
                    <>
                      <dt className="text-muted-foreground">Operation</dt>
                      <dd className="break-all">
                        {inspectedComponent.operation_id}
                      </dd>
                    </>
                  )}
                  {inspectedComponent.operation_step && (
                    <>
                      <dt className="text-muted-foreground">Progress</dt>
                      <dd className="break-words">
                        {inspectedComponent.operation_step}
                      </dd>
                    </>
                  )}
                </dl>
                {inspectedComponent.reason_code && (
                  <p className="text-xs text-muted-foreground">
                    {inspectedComponent.reason_code}
                  </p>
                )}
                {inspectedComponent.details &&
                  Object.keys(inspectedComponent.details).length > 0 && (
                    <p className="text-xs break-words text-muted-foreground">
                      {Object.entries(inspectedComponent.details)
                        .map(([key, value]) => `${key}: ${value}`)
                        .join(" · ")}
                    </p>
                  )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => selected(onOpenRuntime)}
                >
                  Open runtime management{" "}
                  <ArrowUpRight data-icon="inline-end" />
                </Button>
              </section>
            ) : (
              <div
                className="flex min-w-0 flex-col gap-2"
                data-system-center-component-list
              >
                {componentRows.length ? (
                  componentRows.map((component) => (
                    <button
                      key={component.id}
                      type="button"
                      data-system-center-component={component.id}
                      aria-label={`Inspect ${componentTitle(component)}`}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => inspectComponent(component.id)}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium">
                          {componentTitle(component)}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {component.owner}
                        </span>
                      </span>
                      <StatusBadge
                        tone={
                          !currentComponents
                            ? "neutral"
                            : componentState(component) === "ready"
                              ? "success"
                              : componentState(component) === "failed"
                                ? "error"
                                : "neutral"
                        }
                      >
                        {currentComponents
                          ? componentStateLabel(componentState(component))
                          : "Stale"}
                      </StatusBadge>
                    </button>
                  ))
                ) : currentComponents ? (
                  <p className="p-2 text-xs text-muted-foreground">
                    No runtime components available.
                  </p>
                ) : (
                  <p
                    role="status"
                    className="p-2 text-xs text-muted-foreground"
                  >
                    Component status unknown. Waiting for an authenticated Go
                    runtime snapshot.
                  </p>
                )}
                {canonical.phase !== "ready" &&
                  services.map((item) => (
                    <SystemRow key={item.id} item={item} />
                  ))}
                <Button
                  variant="outline"
                  size="sm"
                  className="my-2 w-full"
                  onClick={() => selected(onOpenRuntime)}
                >
                  <Server data-icon="inline-start" /> Runtime management
                </Button>
              </div>
            )}
          </TabsContent>
          <TabsContent value="activity" className="m-0 min-w-0 px-3 py-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold">Operation Center</p>
                <p className="text-xs text-muted-foreground">
                  Source-bound receipts and native progress · no automatic
                  retries
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => selected(onOpenActivity)}
              >
                Full activity <ArrowUpRight data-icon="inline-end" />
              </Button>
            </div>
            {operations.length > 0 && (
              <div
                aria-label="Operation Center receipts"
                className="mb-2 flex flex-col gap-2"
              >
                {operations.map((item) => (
                  <div
                    key={item.key}
                    className="flex min-w-0 flex-col gap-1 rounded-lg border p-2 text-xs"
                    data-operation-source={item.source}
                    data-operation-outcome={item.outcome}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant="outline" className="shrink-0">
                        {item.source === "go"
                          ? "Go"
                          : item.source === "native"
                            ? "Rust"
                            : "Tunnel"}
                      </Badge>
                      <span className="min-w-0 flex-1 font-medium break-all">
                        {item.label}
                      </span>
                      <StatusBadge
                        tone={
                          item.outcome === "verified"
                            ? "success"
                            : item.outcome === "failed"
                              ? "error"
                              : item.outcome === "active"
                                ? "active"
                                : "neutral"
                        }
                      >
                        {item.outcome === "verified"
                          ? "Verified"
                          : item.outcome === "failed"
                            ? "Failed"
                            : item.outcome === "active"
                              ? "Working"
                              : "Unverified"}
                      </StatusBadge>
                    </div>
                    {item.operationId && (
                      <p className="font-mono break-all text-muted-foreground">
                        Operation · {item.operationId}
                      </p>
                    )}
                    <p className="break-words text-muted-foreground">
                      {item.stage.replaceAll("_", " ")}
                      {item.details ? ` · ${item.details}` : ""}
                      {item.runId ? ` · run ${item.runId}` : ""}
                    </p>
                    {item.observedAt && (
                      <p className="text-muted-foreground">
                        {formatUserTime(item.observedAt, {
                          variant: "dateTimeWithSeconds",
                        })}
                      </p>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="self-end"
                      onClick={() =>
                        selected(
                          item.source === "native" || item.source === "go"
                            ? onOpenRuntime
                            : onOpenActivity
                        )
                      }
                    >
                      Inspect{" "}
                      {item.source === "go"
                        ? "runtime"
                        : item.source === "native"
                          ? "restart"
                          : "tunnel events"}
                      <ArrowUpRight data-icon="inline-end" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
            {activity.length ? (
              activity.map((item) => <SystemRow key={item.id} item={item} />)
            ) : !tunnel.events.length && operations.length === 0 ? (
              <p className="p-2 text-xs text-muted-foreground">
                No operation receipts in the current runtime status window.
                Older records may be unavailable.
              </p>
            ) : null}
            {tunnel.events.length > 0 && (
              <div
                className="mt-2 flex flex-col gap-2"
                aria-label="Tunnel reconnect events"
              >
                <p className="text-xs font-semibold">OpenAI Tunnel events</p>
                <LifecycleTimeline
                  compact
                  label="System Center tunnel events"
                  steps={tunnel.events.slice(-8).map((event, index) => ({
                    id: `${event.at}-${index}`,
                    title: event.stage.replaceAll("_", " "),
                    description: event.message,
                    dateTime: event.at,
                    time: formatUserTime(event.at, {
                      variant: "timeWithSeconds",
                    }),
                    state:
                      event.stage === "failed"
                        ? "failed"
                        : event.stage === "timed_out"
                          ? "warning"
                          : event.stage === "connected"
                            ? "completed"
                            : event.stage === tunnel.stage && tunnel.busy
                              ? "active"
                              : "completed",
                  }))}
                />
              </div>
            )}
            {developerModeEnabled && restart.phase !== "idle" && (
              <div
                className="mt-2 flex flex-col gap-2"
                aria-label="Development restart lifecycle"
              >
                <p className="text-xs font-semibold">Development restart</p>
                <LifecycleTimeline
                  compact
                  label="Development restart activity"
                  steps={(restart.logs ?? []).map((log, index) => ({
                    id: String(index),
                    title: log,
                    state: "pending",
                  }))}
                />
                {restart.error && (
                  <p
                    role="alert"
                    className="text-xs break-words text-destructive"
                  >
                    {restart.error}
                  </p>
                )}
              </div>
            )}
            <Separator className="my-3" />
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => selected(onOpenRuntime)}
            >
              Full runtime lifecycle <ArrowUpRight data-icon="inline-end" />
            </Button>
          </TabsContent>
          <TabsContent
            value="tools"
            className="m-0 flex min-w-0 flex-col gap-3 p-3"
          >
            <p className="flex items-center gap-2 text-xs font-semibold">
              <Settings2 className="size-4" /> System tools
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => selected(onOpenRuntime)}
            >
              <Server data-icon="inline-start" /> Runtime management and
              diagnostics
            </Button>
            <Separator />
            <p className="flex items-center gap-2 text-xs font-semibold">
              <Palette className="size-4" /> Desktop appearance
            </p>
            <p className="text-xs text-muted-foreground">
              {preferences.mode === "canvas" ? "Canvas mode" : "Standard mode"}
            </p>
            <DesktopPresentationControls compact />
            <Separator />
            <p className="text-xs font-medium">Theme</p>
            <SystemThemeToggle />
            <Separator />
            <Collapsible
              open={quickNotificationsOpen}
              onOpenChange={setQuickNotificationsOpen}
              className="min-w-0"
            >
              <CollapsibleTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full justify-start"
                >
                  <Bell data-icon="inline-start" /> Desktop notification quick
                  settings
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="min-w-0 pt-2">
                {quickNotificationsOpen && <DesktopNotificationSettings />}
              </CollapsibleContent>
            </Collapsible>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const rows = items.slice(0, 120).map((item) => ({
                  id: item.id,
                  source: item.source,
                  state: item.label,
                  priority: item.priority,
                }))
                const report = {
                  schema_version: 1,
                  target_id: target?.target_id ?? null,
                  phase,
                  go_status: canonical.phase,
                  go_revision: currentComponents ? canonical.revision : null,
                  rows,
                }
                if (!navigator.clipboard?.writeText) {
                  toast.error("Clipboard is unavailable")
                  return
                }
                void navigator.clipboard
                  .writeText(JSON.stringify(report, null, 2))
                  .then(() => toast.success("Safe system status copied"))
                  .catch(() => toast.error("Unable to copy system status"))
              }}
            >
              <ClipboardCopy data-icon="inline-start" /> Copy safe system
              summary
            </Button>
            <Separator />
            <Button
              variant="outline"
              size="sm"
              onClick={() => selected(onOpenAppearance)}
            >
              <MonitorCog data-icon="inline-start" /> Appearance settings
            </Button>
            {developerModeEnabled && (
              <>
                <Separator />
                <p className="flex items-center gap-2 text-xs font-semibold">
                  <Code2 className="size-4" /> Developer tools
                </p>
                <p className="text-xs text-muted-foreground">
                  Build and restart operations require a verified WSL source
                  directory. All lifecycle progress stays in the native
                  launcher.
                </p>
                <div className="rounded-lg border bg-muted/25 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-medium">
                      WSL development source
                    </p>
                    <StatusBadge
                      tone={developerProfile.verified ? "success" : "warn"}
                    >
                      {developerProfile.verified ? "Verified" : "Unavailable"}
                    </StatusBadge>
                  </div>
                  {developerProfile.source_dir && (
                    <p className="mt-1 text-xs break-all text-muted-foreground">
                      {developerProfile.distribution} ·{" "}
                      {developerProfile.source_dir}
                    </p>
                  )}
                  {developerProfile.reason && (
                    <p className="mt-1 text-xs break-words text-muted-foreground">
                      {developerProfile.reason}
                    </p>
                  )}
                </div>
                {activity.map((item) => (
                  <SystemRow key={item.id} item={item} />
                ))}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => selected(onOpenDeveloper)}
                >
                  <Settings2 data-icon="inline-start" /> Source & developer
                  settings
                </Button>
                <Button size="sm" onClick={() => selected(onOpenRuntime)}>
                  <Wrench data-icon="inline-start" /> Runtime development
                  actions
                </Button>
              </>
            )}
          </TabsContent>
        </ScrollArea>
      </Tabs>
      <div
        data-desktop-system-center-footer
        className="flex shrink-0 items-center justify-between gap-2 border-t bg-popover px-3 py-2"
      >
        <Button type="button" size="sm" variant="ghost" onClick={onRefresh}>
          <RefreshCw data-icon="inline-start" /> Refresh
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => selected(onOpenRuntime)}
        >
          <Activity data-icon="inline-start" /> Runtime details{" "}
          <ArrowUpRight data-icon="inline-end" />
        </Button>
      </div>
    </>
  )

  return compactWindow ? (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (next) selectTab("overview")
        else setInspectedComponentId(null)
      }}
    >
      {trigger}
      <DialogContent
        data-desktop-system-center
        className="flex h-[min(36rem,calc(100dvh-1rem))] min-h-0 w-[min(32rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        <DialogTitle className="sr-only">System Center</DialogTitle>
        <DialogDescription className="sr-only">
          Desktop and selected runtime status, services, activity, and tools.
        </DialogDescription>
        {content}
      </DialogContent>
    </Dialog>
  ) : (
    <Popover
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (next) selectTab("overview")
        else setInspectedComponentId(null)
      }}
    >
      {trigger}
      <PopoverContent
        align="end"
        sideOffset={8}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          document
            .querySelector<HTMLButtonElement>(
              "[data-desktop-system-center-trigger]"
            )
            ?.focus()
        }}
        className={cn(
          "flex h-[min(36rem,var(--radix-popover-content-available-height,36rem))] max-h-[min(36rem,var(--radix-popover-content-available-height,36rem))] min-h-0 max-w-[calc(100vw-1rem)] flex-col gap-0 overflow-hidden p-0",
          developerModeEnabled ? "w-[32rem]" : "w-[25rem]"
        )}
        data-desktop-system-center
      >
        {content}
      </PopoverContent>
    </Popover>
  )
}
