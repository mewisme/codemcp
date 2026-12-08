import {
  ArrowUpCircle,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Hammer,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Server,
  Square,
  Wrench,
} from "lucide-react"
import { lazy, Suspense, useEffect, useState } from "react"

import { JsonViewer } from "@/components/display/json-viewer"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader } from "@/components/ui/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import type {
  DesktopConnectionSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"
import type { DesktopSetupClient } from "@/setup/client"

import { useDesktopDeveloperMode } from "../lifecycle/developer-mode"
import { DesktopDeveloperSettings } from "../lifecycle/developer-options"
import { DesktopConfirmation } from "../shell/desktop-confirmation"
import { DesktopDevRestartLifecycle } from "./dev-restart-lifecycle"
import { useRuntimeActions } from "./runtime-actions"
import { RuntimeComponentsExplorer } from "./runtime-components"
import {
  componentState,
  runtimeComponents,
  verifiedReadyCount,
} from "./runtime-components-model"
import { useRuntimeComponentObservation } from "./runtime-components-presentation"
import { RuntimeConfigMaintenance } from "./runtime-config-maintenance"
import {
  inspectRuntimeConfiguration,
  type RuntimeConfigSetting,
  type RuntimeConfigSource,
} from "./runtime-config-safe-read"
import { RuntimeDiagnosticsPanel } from "./runtime-diagnostics"
import { RuntimeObservabilityPanel } from "./runtime-observability"
import { RuntimeReadiness } from "./runtime-readiness"
import { RuntimeSecurityPanel } from "./runtime-security"
import { RuntimeTransportsPanel } from "./runtime-transports"
import { RuntimeUpdateInspector } from "./runtime-update-inspection"

const DesktopSetupDashboard = lazy(() =>
  import("../setup/dashboard").then((module) => ({
    default: module.DesktopSetupDashboard,
  }))
)

function RuntimeConfigInspector({
  session,
}: {
  session: DesktopRuntimeBinding
}) {
  const [source, setSource] = useState<RuntimeConfigSource | null>(null)
  const [settings, setSettings] = useState<RuntimeConfigSetting[]>([])
  const [error, setError] = useState("")
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    let active = true
    void inspectRuntimeConfiguration({
      connected: true,
      targetId: session.targetId,
      generation: session.generation,
      runId: session.runId,
    })
      .then((result) => {
        if (!active) return
        setSource(result.source)
        setSettings(result.settings)
      })
      .catch(() => {
        if (active) setError("Safe configuration inspection is unavailable")
      })
    return () => {
      active = false
    }
  }, [session.targetId, session.generation, session.runId])
  return (
    <section
      className="mb-3 min-w-0 rounded-lg border bg-card/60 p-3 text-xs"
      aria-label="Runtime configuration inspector"
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-medium">Go configuration source</p>
            {error ? (
              <p role="status" className="mt-1 text-muted-foreground">
                {error}
              </p>
            ) : source ? (
              <p className="mt-1 break-words text-muted-foreground">
                {source.file} · {source.format} ·{" "}
                {source.exists ? "Present" : "Missing"} · {settings.length}{" "}
                safely projected settings
              </p>
            ) : (
              <p role="status" className="mt-1 text-muted-foreground">
                Inspecting safe configuration metadata…
              </p>
            )}
          </div>
          {source && settings.length > 0 ? (
            <CollapsibleTrigger asChild>
              <Button
                size="sm"
                variant="outline"
                aria-label={
                  expanded ? "Hide safe settings" : "Show safe settings"
                }
              >
                {expanded ? "Hide snapshot" : "View snapshot"}
                <ChevronDown
                  data-icon="inline-end"
                  className={cn(
                    "transition-transform",
                    expanded && "rotate-180"
                  )}
                />
              </Button>
            </CollapsibleTrigger>
          ) : null}
        </div>
        {source && settings.length > 0 ? (
          <CollapsibleContent className="min-w-0">
            <ScrollArea
              className="mt-3 h-56 min-h-0 w-full min-w-0 overflow-hidden rounded-md border"
              aria-label="Safe Go configuration snapshot"
            >
              <dl className="grid min-w-0 gap-2 p-3">
                {settings.map((setting) => (
                  <div
                    key={setting.key}
                    className="grid min-w-0 gap-1 border-b pb-2 last:border-0"
                  >
                    <dt className="font-medium break-words">{setting.label}</dt>
                    <dd className="break-all text-muted-foreground">
                      {setting.value ||
                        (setting.configured ? "Empty" : "Not configured")}
                    </dd>
                  </div>
                ))}
              </dl>
            </ScrollArea>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
    </section>
  )
}

export function DesktopRuntimeOperatorPage({
  setupClient,
  session,
  connection,
  initialSection,
  onSelectRuntimeTarget,
  target,
  phase,
  generation,
  runId,
  onRefresh,
  onOpenSetupWizard,
}: {
  setupClient?: DesktopSetupClient
  session?: DesktopRuntimeBinding | null
  connection?: DesktopConnectionSnapshot
  initialSection?: string
  onSelectRuntimeTarget?: (targetId: string) => Promise<boolean>
  target: RuntimeTargetView | null
  phase: DesktopShellPhase
  generation?: number
  runId?: string
  onRefresh: () => Promise<unknown> | void
  onOpenSetupWizard?: () => void
}) {
  const { enabled: developerModeEnabled } = useDesktopDeveloperMode()
  const [activeSection, setActiveSection] = useState(() => {
    const requested = initialSection
    return requested === "developer" && developerModeEnabled
      ? "developer"
      : requested === "diagnostics" ||
          requested === "configuration" ||
          requested === "transports"
        ? requested
        : "components"
  })
  useEffect(() => {
    if (!initialSection) return
    const requested =
      initialSection === "developer" && developerModeEnabled
        ? "developer"
        : initialSection === "diagnostics" ||
            initialSection === "configuration" ||
            initialSection === "transports"
          ? initialSection
          : "components"
    queueMicrotask(() => setActiveSection(requested))
  }, [initialSection, developerModeEnabled])
  const canonical = useRuntimeStatusSnapshot()
  const latestObservation = useRuntimeComponentObservation(canonical)
  const canonicalReady =
    canonical.phase === "ready" &&
    canonical.targetId === target?.target_id &&
    canonical.runId === runId &&
    canonical.switchGeneration === generation
  const displayObservation =
    latestObservation &&
    latestObservation.targetId === target?.target_id &&
    latestObservation.runId === runId &&
    latestObservation.switchGeneration === generation
      ? latestObservation
      : null
  const componentIssues = canonicalReady
    ? runtimeComponents(canonical, "", "issues")
    : []
  const {
    busy,
    action,
    setAction,
    update,
    updateOutcome,
    updateVerified,
    connected,
    managed,
    canRestart,
    canDevRestart,
    canStop,
    canStart,
    canRetry,
    readiness,
    readyCount,
    allReady,
    launch,
    retry,
    checkUpdate,
    confirmAction,
  } = useRuntimeActions({ target, phase, generation, runId, onRefresh })

  return (
    <Tabs
      value={activeSection}
      onValueChange={setActiveSection}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden"
    >
      <TabsList
        variant="line"
        aria-label="Runtime management sections"
        className="h-auto min-h-10 w-full shrink-0 flex-wrap justify-start gap-x-2 gap-y-0 border-b"
      >
        <TabsTrigger value="components">Components</TabsTrigger>
        <TabsTrigger value="configuration">Configuration</TabsTrigger>
        <TabsTrigger value="transports">MCP transports</TabsTrigger>
        <TabsTrigger value="observability">
          Telemetry & notifications
        </TabsTrigger>
        <TabsTrigger value="diagnostics">Diagnostics & tools</TabsTrigger>
        <TabsTrigger value="security">Security & maintenance</TabsTrigger>
        {developerModeEnabled && (
          <TabsTrigger value="developer">Developer</TabsTrigger>
        )}
      </TabsList>
      <TabsContent
        value="components"
        className="m-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div
          data-runtime-component-layout
          className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-3"
        >
          <ScrollArea className="min-h-0 w-full min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:flex! [&_[data-slot=scroll-area-viewport]>div]:min-h-full! [&_[data-slot=scroll-area-viewport]>div]:w-full! [&_[data-slot=scroll-area-viewport]>div]:flex-col [&_[data-slot=scroll-area-viewport]>div]:gap-3 [&_[data-slot=scroll-area-viewport]>div]:pr-3">
            <div
              data-runtime-overview-scroll
              className="min-h-0 w-full min-w-0 shrink-0"
            >
              <Card
                size="sm"
                data-runtime-management-card
                className="min-w-0 gap-0 py-0"
              >
                <CardHeader className="flex flex-row flex-wrap items-center gap-3 border-b p-3 sm:p-4">
                  <div className="flex min-w-0 flex-wrap items-center gap-3 py-1">
                    <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                      <Server className="size-5" aria-hidden="true" />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <h2 className="truncate text-sm font-semibold">
                        {target?.name ?? "No runtime selected"}
                      </h2>
                      <p className="text-xs break-words text-muted-foreground">
                        {target
                          ? [
                              `${target.platform} / ${target.arch}`,
                              target.runtime_version,
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          : "Select a target in the Desktop header"}
                      </p>
                    </div>
                    <div
                      className={`ml-auto flex items-center gap-1.5 text-xs font-medium ${connected ? "text-emerald-500" : "text-muted-foreground"}`}
                      role="status"
                    >
                      {connected ? (
                        <CircleCheck className="size-3.5" />
                      ) : (
                        <CircleAlert className="size-3.5" />
                      )}
                      <span>
                        {connected
                          ? "Connected"
                          : (target?.state ?? "Not selected")}
                      </span>
                    </div>
                  </div>
                  <CardAction className="ml-auto flex shrink-0 items-center gap-1.5 self-center">
                    <Button
                      aria-label="Refresh runtime"
                      title="Refresh runtime"
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => void onRefresh()}
                      disabled={busy}
                    >
                      <RefreshCw className="size-4" />
                    </Button>
                    {canStart && (
                      <Button
                        size="sm"
                        onClick={() => void launch()}
                        disabled={busy}
                      >
                        <ArrowUpCircle data-icon="inline-start" /> Start runtime
                      </Button>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          size="icon-sm"
                          variant="outline"
                          aria-label="More runtime actions"
                          disabled={busy || !target}
                        >
                          <MoreHorizontal className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-48">
                        <DropdownMenuItem
                          disabled={!canStart || busy}
                          onSelect={() => void launch()}
                        >
                          <ArrowUpCircle /> Start runtime
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!canRestart || busy}
                          onSelect={() => setAction("restart")}
                        >
                          <RotateCcw /> Restart runtime
                        </DropdownMenuItem>
                        {canDevRestart && (
                          <DropdownMenuItem
                            disabled={!canDevRestart || busy}
                            onSelect={() => setAction("dev-restart")}
                          >
                            <Hammer /> Dev rebuild & restart
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          disabled={!canRetry || busy}
                          onSelect={() => void retry()}
                        >
                          <Wrench /> Retry attachment
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          disabled={!canStop || busy}
                          onSelect={() => setAction("down")}
                        >
                          <Square /> Stop runtime
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </CardAction>
                </CardHeader>
                <CardContent className="flex flex-col gap-0 p-3 sm:p-4">
                  <p className="text-xs font-semibold">
                    Go runtime prerequisites
                  </p>
                  <RuntimeReadiness
                    readiness={readiness}
                    readyCount={readyCount}
                    allReady={allReady}
                    connected={connected}
                  />
                  <Separator className="my-3" />
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <h3 className="text-sm font-medium">Runtime version</h3>
                      <p className="text-xs text-muted-foreground">
                        Installed {target?.runtime_version || "Unknown"}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!connected || busy}
                        onClick={() => void checkUpdate()}
                      >
                        <RefreshCw data-icon="inline-start" /> Check updates
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!connected || !managed || busy}
                        onClick={() => setAction("update")}
                      >
                        <ArrowUpCircle data-icon="inline-start" /> Update
                        runtime
                      </Button>
                    </div>
                  </div>
                  <div className="mt-3">
                    <RuntimeUpdateInspector
                      update={update}
                      outcome={updateOutcome}
                      verified={updateVerified}
                    />
                    {update && <JsonViewer value={update} />}
                  </div>
                  <Separator className="my-3" />
                  <RuntimeConfigMaintenance
                    target={target}
                    busy={busy}
                    runId={runId}
                    onRefresh={onRefresh}
                  />
                </CardContent>
              </Card>
            </div>
            <Card
              size="sm"
              data-runtime-components-card
              className="flex h-[28rem] min-w-0 shrink-0 flex-col overflow-hidden"
            >
              <CardContent className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden p-3 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold">
                      Runtime components
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      Go-owned service health, independent operations and
                      authorized diagnostics
                    </p>
                  </div>
                  <span role="status" className="text-xs text-muted-foreground">
                    {canonicalReady
                      ? `${runtimeComponents(canonical).length} components · ${verifiedReadyCount(canonical)} verified ready`
                      : displayObservation
                        ? `${runtimeComponents(displayObservation).length} last observed · health unverified`
                        : "Health unobserved"}
                  </span>
                </div>
                {componentIssues.length > 0 && (
                  <div
                    aria-label="Runtime issue center"
                    className="rounded-lg border p-3"
                  >
                    <p className="text-xs font-semibold">
                      {componentIssues.length} component issues
                    </p>
                    {componentIssues.slice(0, 8).map((item) => (
                      <p
                        className="mt-1 text-xs text-muted-foreground"
                        key={item.id}
                      >
                        {item.id} · {componentState(item)} ·{" "}
                        {item.reason_code || item.health}
                      </p>
                    ))}
                  </div>
                )}
                <RuntimeComponentsExplorer
                  className="flex-1"
                  observedSnapshot={displayObservation}
                />
              </CardContent>
            </Card>
          </ScrollArea>
          <DesktopConfirmation
            open={action !== null}
            onOpenChange={(open) => {
              if (!open) setAction(null)
            }}
            title={
              action === "down"
                ? "Stop managed runtime?"
                : action === "dev-restart"
                  ? "Rebuild and restart development runtime?"
                  : action === "restart"
                    ? "Restart managed runtime?"
                    : "Update managed runtime?"
            }
            description={
              action === "dev-restart"
                ? "Rebuild the embedded frontend and Go binary from the configured WSL development source, restart the managed service, then verify readiness. Active sessions will be interrupted. Desktop remains open to show progress."
                : action === "update"
                  ? "CodeMCP downloads and installs the latest release, then restarts the managed runtime. Desktop sessions and active work are interrupted; if the restart fails the previous version is restored. Package-manager installs are never changed here: Desktop shows the command to run instead. The launcher itself is not updated."
                  : "This command is executed through CodeMCP's canonical runtime lifecycle. It may interrupt Desktop sessions and active work. The launcher itself will not be updated."
            }
            confirmLabel={`Confirm ${action === "down" ? "stop" : action === "dev-restart" ? "rebuild & restart" : action === "restart" ? "restart" : "update"}`}
            destructive={action === "down"}
            onConfirm={() => void confirmAction()}
          />
        </div>
      </TabsContent>
      <TabsContent value="configuration" className="m-0 min-h-0 flex-1">
        <ScrollArea className="h-full">
          <div className="p-3">
            <div className="mb-3 flex justify-end">
              <Button
                variant="outline"
                onClick={onOpenSetupWizard}
                disabled={!onOpenSetupWizard}
              >
                Run Setup Wizard
              </Button>
            </div>
            {session && (
              <RuntimeConfigInspector
                key={`${session.targetId}:${session.generation}:${session.runId}`}
                session={session}
              />
            )}
            {session && setupClient && onSelectRuntimeTarget ? (
              <Suspense
                fallback={<p role="status">Loading runtime configuration…</p>}
              >
                <DesktopSetupDashboard
                  key={`${session.targetId}:${session.generation}:${session.runId}`}
                  client={setupClient}
                  session={session}
                  onSelectRuntimeTarget={onSelectRuntimeTarget}
                />
              </Suspense>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">
                Configuration is unavailable until the selected Go runtime is
                connected.
              </p>
            )}
          </div>
        </ScrollArea>
      </TabsContent>
      <TabsContent value="transports" className="m-0 min-h-0 flex-1">
        <ScrollArea className="h-full">
          <RuntimeTransportsPanel
            key={`${target?.target_id}:${generation}:${runId}`}
            binding={{
              targetId: session?.targetId ?? "",
              generation: session?.generation,
              runId: session?.runId,
              connected: phase === "connected",
            }}
          />
        </ScrollArea>
      </TabsContent>
      <TabsContent value="security" className="m-0 min-h-0 flex-1">
        <ScrollArea className="h-full">
          <RuntimeSecurityPanel
            key={`${target?.target_id}:${generation}:${runId}`}
            binding={{
              targetId: session?.targetId ?? "",
              generation: session?.generation,
              runId: session?.runId,
              connected: phase === "connected",
            }}
          />
        </ScrollArea>
      </TabsContent>
      <TabsContent value="diagnostics" className="m-0 min-h-0 flex-1">
        <ScrollArea className="h-full">
          <RuntimeDiagnosticsPanel
            key={`${target?.target_id}:${generation}:${runId}`}
            binding={{
              targetId: session?.targetId ?? "",
              generation: session?.generation,
              runId: session?.runId,
              connected: phase === "connected",
            }}
            target={target}
            connection={
              connection ?? {
                phase: "disconnected",
                control_connected: false,
                stream_connected: false,
                reconnect_attempt: 0,
                runtime_replacements: 0,
              }
            }
            snapshot={canonical}
            onOpenComponents={() => setActiveSection("components")}
            onOpenMaintenance={() => setActiveSection("components")}
            onRefresh={() => void onRefresh()}
          />
        </ScrollArea>
      </TabsContent>
      <TabsContent value="observability" className="m-0 min-h-0 flex-1">
        <ScrollArea className="h-full">
          <RuntimeObservabilityPanel
            key={`${target?.target_id}:${generation}:${runId}`}
            binding={{
              targetId: session?.targetId ?? "",
              generation: session?.generation,
              runId: session?.runId,
              connected: phase === "connected",
            }}
            snapshot={canonical}
            onOpenConfiguration={() => setActiveSection("configuration")}
            onOpenComponents={() => setActiveSection("components")}
          />
        </ScrollArea>
      </TabsContent>
      {developerModeEnabled && (
        <TabsContent value="developer" className="m-0 min-h-0 flex-1">
          <ScrollArea className="h-full">
            <div className="flex flex-col gap-3 p-3">
              <DesktopDeveloperSettings />
              {target && (
                <DesktopDevRestartLifecycle targetId={target.target_id} />
              )}
            </div>
          </ScrollArea>
        </TabsContent>
      )}
    </Tabs>
  )
}
