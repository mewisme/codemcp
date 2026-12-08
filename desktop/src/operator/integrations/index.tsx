import {
  Activity,
  Download,
  RefreshCw,
  Search,
  Settings2,
  ShieldAlert,
  Trash2,
  Wrench,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"

import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "@/shell/page-header-actions"

import {
  allowedActions,
  type IntegrationBinding,
  integrationDefinitions,
  type IntegrationDetail,
  type IntegrationId,
  integrationSummary,
  integrationTargetID,
  isManagedIntegration,
  readIntegration,
  runIntegrationAction,
} from "./model"

type Action = ReturnType<typeof allowedActions>[number]
type Pending = { id: IntegrationId; action: Action } | null
const displayedIntegrations = integrationDefinitions.filter(
  (entry) => entry.id !== "cf-tunnel"
)
const labels: Record<Action, string> = {
  probe: "Run probe",
  install: "Install",
  "install.global": "Use/inspect PATH executable",
  enable: "Enable",
  disable: "Disable",
  doctor: "Local doctor",
  update: "Update",
  remove: "Remove",
}
const confirmRequired = (action: Action) =>
  !["probe", "doctor", "install.global"].includes(action)
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Go integration operation failed"
const boolEvidence = (value: boolean | null | undefined) =>
  value == null ? "Unknown" : value ? "Yes" : "No"

export function DesktopIntegrationsPage({
  binding,
}: {
  binding: IntegrationBinding
}) {
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const active =
    connected && Boolean(targetId && runId && Number.isSafeInteger(generation))
  const snapshot = useRuntimeStatusSnapshot()
  const fresh =
    active &&
    snapshot.phase === "ready" &&
    snapshot.targetId === targetId &&
    snapshot.runId === runId &&
    snapshot.switchGeneration === generation
  const [selectedId, setSelectedId] = useState<IntegrationId>("rtk")
  const [search, setSearch] = useState("")
  const [detail, setDetail] = useState<IntegrationDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Pending>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [revision, setRevision] = useState(0)
  const [tab, setTab] = useState("overview")
  const epoch = useRef(0)
  const selected = displayedIntegrations.find(
    (entry) => entry.id === selectedId
  )!
  const configuredDefaults =
    selectedId === "ponytail"
      ? detail?.ponytail
      : selectedId === "caveman"
        ? detail?.caveman
        : undefined
  const observed = integrationSummary(
    selectedId,
    fresh ? snapshot.targets[integrationTargetID(selectedId)] : undefined
  )
  const results = displayedIntegrations.filter((entry) =>
    (entry.name + " " + entry.owner + " " + entry.description)
      .toLowerCase()
      .includes(search.toLowerCase().trim())
  )
  const refresh = () => {
    if (active && !busy) setRevision((value) => value + 1)
  }

  useEffect(() => {
    const marker = ++epoch.current
    const ref = epoch
    queueMicrotask(() => {
      if (ref.current !== marker) return
      setDetail(null)
      setNotice("")
      setError("")
      setLoading(
        Boolean(
          active &&
          (selected.status ||
            selected.id === "ponytail" ||
            selected.id === "caveman" || selected.id === "karpathy")
        )
      )
      setTab("overview")
    })
    if (
      active &&
      (selected.status ||
        selected.id === "ponytail" ||
        selected.id === "caveman" || selected.id === "karpathy")
    ) {
      void readIntegration(bound, selected.id)
        .then((result) => {
          if (ref.current === marker) setDetail(result)
        })
        .catch((cause) => {
          if (ref.current === marker) setError(errorText(cause))
        })
        .finally(() => {
          if (ref.current === marker) setLoading(false)
        })
    }
    return () => {
      ref.current++
    }
  }, [bound, active, selected, revision])

  const execute = async (id: IntegrationId, action: Action) => {
    if (!active || busy || id !== selectedId) return
    const marker = epoch.current
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const result = await runIntegrationAction(bound, id, action)
      if (marker !== epoch.current) return
      setNotice("outcome" in result ? result.outcome : "Go completed operation")
      setRevision((value) => value + 1)
    } catch (cause) {
      if (marker === epoch.current) setError(errorText(cause))
    } finally {
      if (marker === epoch.current) setBusy(false)
    }
  }
  const action = (name: Action) => {
    if (!active || busy || !selected.actions[name]) return
    if (confirmRequired(name)) setPending({ id: selectedId, action: name })
    else void execute(selectedId, name)
  }
  const actions = allowedActions(selectedId, detail).filter((name) => {
    if (name === "enable" && detail?.enabled === true) return false
    if (name === "disable" && detail?.enabled === false) return false
    if (name === "remove" && detail?.installed !== true) return false
    if (name === "install" && detail?.supported === false) return false
    return true
  })

  return (
    <section
      aria-label="Runtime integrations"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh selected integration">
          <DesktopPageActionButton
            size="sm"
            variant="ghost"
            aria-label="Refresh integration"
            disabled={!active || busy || loading}
            onClick={refresh}
          >
            <RefreshCw data-icon="inline-start" />
            <span data-desktop-action-label>Refresh</span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>
      {!active && (
        <Alert>
          <ShieldAlert />
          <AlertDescription>
            Connect to a Go runtime to inspect integrations.
          </AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive" role="alert">
          <ShieldAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(16rem,0.8fr)_minmax(0,1.2fr)]">
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="shrink-0 border-b">
            <CardTitle>
              Managed integrations{" "}
              <Badge variant="outline">{displayedIntegrations.length}</Badge>
            </CardTitle>
            <CardDescription>
              Go-owned state, explicit diagnostics and supported actions
            </CardDescription>
            <div className="relative">
              <Search
                className="absolute top-2.5 left-2.5 size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                aria-label="Search integrations"
                placeholder="Search integrations"
                value={search}
                className="pl-9"
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <ScrollArea className="h-full">
              <div className="flex flex-col gap-1 p-3">
                {results.map((entry) => {
                  const item = integrationSummary(
                    entry.id,
                    fresh
                      ? snapshot.targets[integrationTargetID(entry.id)]
                      : undefined
                  )
                  return (
                    <Button
                      key={entry.id}
                      aria-pressed={selectedId === entry.id}
                      disabled={busy}
                      variant={entry.id === selectedId ? "secondary" : "ghost"}
                      className="h-auto min-w-0 justify-start gap-2 px-3 py-2 text-left"
                      onClick={() => setSelectedId(entry.id)}
                    >
                      <Activity className="shrink-0" data-icon="inline-start" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {entry.name}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {item.stale
                            ? "Unobserved"
                            : item.enabled === false
                              ? "Disabled"
                              : item.phase}
                        </span>
                      </span>
                      <Badge variant={item.ready ? "secondary" : "outline"}>
                        {item.ready ? "Ready" : "Unknown"}
                      </Badge>
                    </Button>
                  )
                })}
                {results.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">
                    No integrations match.
                  </p>
                )}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="shrink-0 border-b">
            <CardTitle>{selected.name}</CardTitle>
            <CardDescription>{selected.description}</CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <Tabs
              value={tab}
              onValueChange={setTab}
              className="flex h-full min-h-0 flex-col gap-0"
            >
              <TabsList
                variant="line"
                className="w-full shrink-0 justify-start rounded-none border-b px-3"
              >
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="management">Management</TabsTrigger>
              </TabsList>
              <TabsContent value="overview" className="m-0 min-h-0 flex-1">
                <ScrollArea className="h-full">
                  <div className="flex flex-col gap-4 p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">
                        {observed.stale ? "Unobserved" : observed.phase}
                      </Badge>
                      <Badge variant="outline">{observed.health}</Badge>
                      <Badge variant="outline">{selected.owner}</Badge>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {selectedId === "ponytail" || selectedId === "caveman" ? (
                        <>
                          <Evidence
                            label="Configured default active (Go)"
                            value={boolEvidence(configuredDefaults?.active)}
                          />
                          <Evidence
                            label="Configured default mode (Go)"
                            value={configuredDefaults?.defaultMode ?? "Unknown"}
                          />
                          <Evidence
                            label="Go runtime observation"
                            value={
                              observed.stale ? "Unobserved" : observed.phase
                            }
                          />
                          <Evidence
                            label="Runtime ready (Go observation)"
                            value={
                              observed.stale
                                ? "Unobserved"
                                : boolEvidence(observed.ready)
                            }
                          />
                        </>
                      ) : (
                        <>
                          <Evidence
                            label="Enabled (Go)"
                            value={boolEvidence(observed.enabled)}
                          />
                          <Evidence
                            label="Configured path"
                            value={boolEvidence(observed.configured)}
                          />
                          {selectedId !== "cf-tunnel" && (
                            <Evidence
                              label="Installed"
                              value={boolEvidence(detail?.installed)}
                            />
                          )}
                          <Evidence
                            label={
                              selectedId === "typesafe"
                                ? "Local configuration readiness"
                                : selectedId === "semantic"
                                  ? "Explanation effective"
                                  : selectedId === "cf-tunnel"
                                    ? "Go module linked"
                                    : "Binary verified"
                            }
                            value={boolEvidence(detail?.available)}
                          />
                          {selectedId !== "cf-tunnel" && (
                            <Evidence
                              label="Platform support"
                              value={boolEvidence(detail?.supported)}
                            />
                          )}
                          <Evidence
                            label="Runtime ready"
                            value={
                              observed.stale
                                ? "Unobserved"
                                : boolEvidence(observed.ready)
                            }
                          />
                        </>
                      )}
                    </div>
                    {loading && <Skeleton className="h-16 w-full" />}
                    {detail &&
                      selectedId !== "ponytail" &&
                      selectedId !== "caveman" && (
                        <>
                          <Separator />
                          <p className="text-xs font-medium">
                            Explicit Go inspection
                          </p>
                          {detail.state && (
                            <Evidence label="State" value={detail.state} />
                          )}
                          {detail.source && (
                            <Evidence label="Source" value={detail.source} />
                          )}
                          {detail.version && (
                            <Evidence label="Version" value={detail.version} />
                          )}
                          {selectedId === "cf-tunnel" &&
                            fresh &&
                            detail.cloudflare && (
                              <>
                                {detail.cloudflare.quickURL && (
                                  <Evidence
                                    label="Quick public URL"
                                    value={detail.cloudflare.quickURL}
                                  />
                                )}
                                {detail.cloudflare.managedID && (
                                  <Evidence
                                    label="Managed tunnel ID"
                                    value={detail.cloudflare.managedID}
                                  />
                                )}
                                {detail.cloudflare.managedHost && (
                                  <Evidence
                                    label="Managed hostname"
                                    value={detail.cloudflare.managedHost}
                                  />
                                )}
                              </>
                            )}
                          {detail.model && (
                            <Evidence label="Model" value={detail.model} />
                          )}
                          {detail.timeout !== undefined && (
                            <Evidence
                              label="Timeout"
                              value={String(detail.timeout) + " ms"}
                            />
                          )}
                        </>
                      )}
                    {selectedId === "codegraph" && (
                      <Alert>
                        <AlertDescription>
                          Global executable only. Manage workspace indexes from
                          their Workspace inspector.
                        </AlertDescription>
                      </Alert>
                    )}
                    {selectedId === "cf-tunnel" && (
                      <Alert>
                        <AlertDescription>
                          Cloudflare ingress is managed under Runtime → MCP
                          transports. Its authentication is separate from HTTP
                          loopback.
                        </AlertDescription>
                      </Alert>
                    )}
                    {selectedId === "ponytail" && (
                      <>
                        <Alert>
                          <AlertDescription>
                            These are persisted Go defaults, not the current
                            per-controller and workspace Ponytail mode. Runtime
                            guidance may be lite, full, ultra or off; review is
                            a one-shot response, not a stored mode. This
                            inspector does not read or change runtime state.
                          </AlertDescription>
                        </Alert>
                        <Separator />
                        <p className="text-sm font-medium">
                          Ponytail v5 guidance
                        </p>
                        <p className="text-sm text-muted-foreground">
                          Lite: implement the request and suggest a smaller
                          alternative. Full: reuse existing code and platform
                          features before adding new code. Ultra: aggressively
                          question speculative scope and favor minimal changes.
                          Off suspends guidance for the controller.
                        </p>
                      </>
                    )}
                    {selectedId === "caveman" && (
                      <>
                        <Alert>
                          <AlertDescription>
                            These are persisted Go defaults, not the current
                            Caveman mode for any controller or workspace. The Go
                            caveman_turn controller tracks its own runtime mode,
                            including off. This inspector does not read or
                            change controller state; Go observation is separate
                            from the configured default.
                          </AlertDescription>
                        </Alert>
                        <Separator />
                        <p className="text-sm font-medium">
                          Caveman v4 response guidance
                        </p>
                        <p className="text-sm text-muted-foreground">
                          Lite removes filler while keeping full sentences; full
                          permits terse fragments; ultra maximizes compression
                          without losing technical meaning. Wenyan-lite,
                          wenyan-full and wenyan-ultra use progressively more
                          compressed classical Chinese. Code, error text, safety
                          warnings and the user's language remain intact.
                        </p>
                      </>
                    )}
                    {!isManagedIntegration(selectedId) && (
                      <p className="text-sm text-muted-foreground">
                        No supported executable management operation. Enabled
                        configuration is not proof of availability.
                      </p>
                    )}
                  </div>
                </ScrollArea>
              </TabsContent>
              <TabsContent value="management" className="m-0 min-h-0 flex-1">
                <ScrollArea className="h-full">
                  <div className="flex flex-col gap-4 p-4">
                    <p className="text-sm text-muted-foreground">
                      All commands run through the current Go operation owner.
                      No installer, network request or probe runs from passive
                      status synchronization.
                    </p>
                    {loading && <Skeleton className="h-12 w-full" />}
                    <div className="flex flex-wrap gap-2">
                      {actions.map((name) => (
                        <Button
                          key={name}
                          size="sm"
                          variant={
                            name === "remove"
                              ? "destructive"
                              : confirmRequired(name)
                                ? "outline"
                                : "secondary"
                          }
                          disabled={!active || busy || loading}
                          onClick={() => action(name)}
                        >
                          {name === "remove" ? (
                            <Trash2 data-icon="inline-start" />
                          ) : name === "install" ? (
                            <Download data-icon="inline-start" />
                          ) : (
                            <Wrench data-icon="inline-start" />
                          )}
                          {labels[name]}
                        </Button>
                      ))}
                    </div>
                    {actions.length === 0 && (
                      <Alert>
                        <Settings2 />
                        <AlertDescription>
                          This owner has no dedicated mutation; Go configuration
                          remains the authority.
                        </AlertDescription>
                      </Alert>
                    )}
                    {selectedId === "ponytail" && (
                      <section
                        aria-label="Ponytail prompt commands"
                        className="space-y-3 text-sm"
                      >
                        <p className="font-medium">
                          Ponytail v5 prompt commands
                        </p>
                        <p className="text-muted-foreground">
                          Controller mode: <code>/ponytail</code> or{" "}
                          <code>/ponytail default</code> restores the configured
                          intensity; <code>/ponytail lite</code>,{" "}
                          <code>/ponytail full</code>,{" "}
                          <code>/ponytail ultra</code>, and{" "}
                          <code>/ponytail off</code> select a runtime mode.
                          "stop ponytail" and "normal mode" also turn off
                          guidance. Off is not a persisted default mode.
                        </p>
                        <p className="text-muted-foreground">
                          Review and one-shot workflows:{" "}
                          <code>/ponytail-review</code> (change review),{" "}
                          <code>/ponytail-audit</code> (repository audit),{" "}
                          <code>/ponytail-debt</code> (shortcut ledger),{" "}
                          <code>/ponytail-gain</code> (published benchmark), and{" "}
                          <code>/ponytail-help</code> (command reference).
                        </p>
                        <p className="text-xs text-muted-foreground">
                          These are prompt references, not Desktop operations.
                          The Go ponytail_turn controller returns instructions
                          for the host agent to execute. One-shot workflows,
                          including review, leave the controller mode and
                          persisted defaults unchanged. No token or cost
                          measurements are collected here.
                        </p>
                      </section>
                    )}
                    {selectedId === "caveman" && (
                      <section
                        aria-label="Caveman prompt reference"
                        className="space-y-3 text-sm"
                      >
                        <p className="font-medium">
                          Caveman v4 local reference
                        </p>
                        <p className="text-muted-foreground">
                          Native controller: <code>/caveman</code> restores the
                          configured default. <code>/caveman lite</code>,{" "}
                          <code>/caveman full</code>,{" "}
                          <code>/caveman ultra</code>,{" "}
                          <code>/caveman wenyan-lite</code>,{" "}
                          <code>/caveman wenyan-full</code> and{" "}
                          <code>/caveman wenyan-ultra</code> select runtime
                          modes. <code>/caveman wenyan</code> aliases
                          wenyan-full. <code>/caveman off</code>, "stop caveman"
                          and "normal mode" disable runtime guidance, not
                          persisted defaults.
                        </p>
                        <p className="text-muted-foreground">
                          CodeMCP provides native Go voice guidance and one-shot
                          prompt references. The upstream voice names{" "}
                          <code>caveman</code>, <code>ultracave</code> and{" "}
                          <code>megacave</code> describe guidance styles, not
                          additional Desktop actions or binary integrations.
                        </p>
                        <p className="text-muted-foreground">
                          Local one-shot references:{" "}
                          <code>/caveman-commit</code> (terse Conventional
                          Commit message, no Git mutation),{" "}
                          <code>/caveman-review</code> (line-specific review, no
                          approval), and <code>/caveman-help</code> (reference
                          card, no mode change).
                        </p>
                        <p className="text-xs text-muted-foreground">
                          One-shots provide guidance, not executable Desktop
                          actions. Native <code>caveman_turn</code> supplies
                          response guidance; it does not run shell commands.
                        </p>
                        <p className="text-muted-foreground">
                          Opt-in <code>caveman_local_read</code> previews an
                          authorized workspace file locally with ReadLess
                          log/json/csv/yaml summarization (1 MiB maximum input;
                          1–64 KiB output). It reports a source SHA-256 hash;
                          summaries can omit information. Re-read the original
                          with <code>read_text_file</code> for full content
                          instead of treating a preview as canonical.
                        </p>
                        <p className="text-muted-foreground">
                          <code>caveman_local_suggest</code>, when registered,
                          provides advisory local suggestions only; it never
                          executes a shell command. Neither tool is invoked by
                          this inspector.
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Upstream Caveman Cloud, Auto routing, telemetry,
                          proxy/Engine and binary installers are not used. Token
                          or cost savings are not claimed without measurement.
                          This inspector does not report tool registration or
                          live controller status.
                        </p>
                      </section>
                    )}
                    {(selectedId === "typesafe" ||
                      selectedId === "semantic" ||
                      selectedId === "codegraph" ||
                      selectedId === "ponytail" ||
                      selectedId === "caveman" ||
                      selectedId === "fanout") && (
                      <Button size="sm" variant="outline" asChild>
                        <Link to="/settings">
                          <Settings2 data-icon="inline-start" /> Open Settings
                        </Link>
                      </Button>
                    )}
                    {selectedId === "typesafe" && (
                      <p className="text-xs text-muted-foreground">
                        API key credentials are stored by Go. No raw key is
                        exposed here.
                      </p>
                    )}
                  </div>
                </ScrollArea>
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      </div>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm integration action</AlertDialogTitle>
            <AlertDialogDescription>
              {pending
                ? labels[pending.action] + " for " + pending.id + "."
                : ""}{" "}
              Go will authorize this against the current runtime.{" "}
              {pending?.action === "install"
                ? "Go downloads the pinned managed executable and verifies its checksum before activation. "
                : ""}
              Executable and provider changes may affect existing sessions.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const next = pending
                setPending(null)
                if (next) void execute(next.id, next.action)
              }}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
function Evidence({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-sm font-medium break-words">{value}</p>
    </div>
  )
}
