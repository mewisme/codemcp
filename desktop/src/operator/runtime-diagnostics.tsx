import { ClipboardCopy, RefreshCw, SearchCheck, Wrench } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { Alert, AlertDescription } from "@/components/ui/alert"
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
import type {
  DesktopConnectionSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import {
  classifyRuntimeEvidence,
  type DiagnosticReport,
  type DiagnosticsBinding,
  readDiagnosticOperations,
  readDiagnostics,
  readRuntimeAbout,
  readRuntimeHealth,
  readRuntimeInterfaces,
  readServices,
  readTools,
  type RuntimeAbout,
  type RuntimeHealth,
  type RuntimeNetworkInterface,
  type RuntimeServices,
  type ToolEntry,
} from "./runtime-diagnostics-model"

type Domain =
  | "doctor"
  | "services"
  | "tools"
  | "operations"
  | "health"
  | "network"
  | "about"
function StateLine({
  title,
  value,
  detail,
}: {
  title: string
  value: string
  detail?: string
}) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 rounded-md border p-2.5">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        {detail && (
          <p className="text-xs break-words text-muted-foreground">{detail}</p>
        )}
      </div>
      <Badge variant="outline" className="shrink-0">
        {value}
      </Badge>
    </div>
  )
}
type Reports = {
  doctor: DiagnosticReport | null
  tools: ToolEntry[] | null
  services: RuntimeServices | null
  operations: Awaited<ReturnType<typeof readDiagnosticOperations>> | null
  health: RuntimeHealth | null
  network: RuntimeNetworkInterface[] | null
  about: RuntimeAbout | null
}
const emptyReports = (): Reports => ({
  doctor: null,
  tools: null,
  services: null,
  operations: null,
  health: null,
  network: null,
  about: null,
})
export function RuntimeDiagnosticsPanel({
  binding,
  target,
  connection,
  snapshot,
  onOpenComponents,
  onOpenMaintenance,
  onRefresh,
}: {
  binding: DiagnosticsBinding
  target: RuntimeTargetView | null
  connection: DesktopConnectionSnapshot
  snapshot: RuntimeStatusSnapshot
  onOpenComponents: () => void
  onOpenMaintenance: () => void
  onRefresh: () => void
}) {
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const eligible =
    connected && Boolean(targetId && runId && Number.isSafeInteger(generation))
  const [reports, setReports] = useState<Reports>(emptyReports)
  const [busy, setBusy] = useState<Domain | null>(null)
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [loaded, setLoaded] = useState(false)
  const epoch = useRef(0)
  useEffect(() => {
    const ref = epoch
    ++ref.current
    queueMicrotask(() => {
      setReports(emptyReports())
      setError("")
      setBusy(null)
      setLoaded(false)
    })
    return () => {
      ref.current++
    }
  }, [bound])
  const evidence = classifyRuntimeEvidence(target, connection, snapshot)
  async function run(domain: Domain) {
    if (!eligible || busy) return
    const current = epoch.current
    setBusy(domain)
    setError("")
    try {
      const result =
        domain === "doctor"
          ? await readDiagnostics(bound)
          : domain === "services"
            ? await readServices(bound)
            : domain === "tools"
              ? await readTools(bound)
              : domain === "health"
                ? await readRuntimeHealth(bound)
                : domain === "network"
                  ? await readRuntimeInterfaces(bound)
                  : domain === "about"
                    ? await readRuntimeAbout(bound)
                    : await readDiagnosticOperations(bound)
      if (epoch.current !== current) return
      setReports((previous) => ({ ...previous, [domain]: result }))
      setLoaded(true)
    } catch {
      if (epoch.current === current)
        setError(
          "The current runtime refused this diagnostic operation or returned an invalid response."
        )
    } finally {
      if (epoch.current === current) setBusy(null)
    }
  }
  const filtered =
    reports.tools?.filter((tool) =>
      (tool.name + " " + tool.title + " " + tool.description)
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    ) ?? []
  return (
    <section
      aria-label="Runtime diagnostics and tools"
      className="flex min-w-0 flex-col gap-3 p-3"
    >
      {!eligible && (
        <Alert role="status">
          <AlertDescription>
            Runtime offline or session unbound. Detailed Go operations are
            unavailable.
          </AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Card size="sm">
        <CardHeader>
          <CardTitle>Readiness & provenance</CardTitle>
          <CardDescription>
            Go control/stream transport, native ownership, Go service
            prerequisites and canonical owner health are distinct evidence.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2 sm:grid-cols-2">
          <StateLine
            title="Go control channel"
            value={connection.control_connected ? "Connected" : "Disconnected"}
          />
          <StateLine
            title="Go event stream"
            value={connection.stream_connected ? "Connected" : "Disconnected"}
          />
          <StateLine
            title="Native launcher / ownership"
            value={evidence.native.replaceAll("_", " ")}
            detail={
              evidence.nativeReasons.join(", ") ||
              "No native diagnostic codes observed"
            }
          />
          <StateLine
            title="Canonical Go owner status"
            value={evidence.go.replaceAll("_", " ")}
            detail={
              evidence.ownerSource +
              (evidence.ownerRevision === null
                ? " · unverified"
                : " · revision " + evidence.ownerRevision)
            }
          />
          <StateLine
            title="Configured Go prerequisites"
            value={
              evidence.pendingPrerequisites.length ? "Pending" : "None pending"
            }
            detail={
              evidence.pendingPrerequisites.join(", ") ||
              "This is not a WebView health signal"
            }
          />
          <StateLine
            title="Selected runtime"
            value={target?.state ?? "Unobserved"}
            detail={target?.name ?? "No selected target"}
          />
          <Button size="sm" variant="outline" onClick={onRefresh}>
            <RefreshCw data-icon="inline-start" />
            Refresh native target
          </Button>
          <Button size="sm" variant="outline" onClick={onOpenComponents}>
            <Wrench data-icon="inline-start" />
            Go component inspector
          </Button>
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Runtime identity & network</CardTitle>
          <CardDescription>
            Read-only Go health, version and discovered network interfaces. No
            external probe or runtime mutation.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("health")}
            >
              Read Go health
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("about")}
            >
              Read Go version
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("network")}
            >
              List network interfaces
            </Button>
          </div>
          {reports.health && (
            <StateLine
              title="Go config health"
              value={reports.health.ok ? "Reported healthy" : "Not healthy"}
            />
          )}
          {reports.about && (
            <div className="grid gap-2 sm:grid-cols-2">
              <StateLine
                title="Go runtime version"
                value={reports.about.version}
                detail={reports.about.commit || "Commit unobserved"}
              />
              <StateLine
                title="Go process observation"
                value={
                  reports.about.runtimeRunning ? "Running" : "Not observed"
                }
                detail={reports.about.serverUptime}
              />
            </div>
          )}
          {reports.network && (
            <div
              role="region"
              aria-label="Discovered Go network interfaces"
              className="grid gap-2 sm:grid-cols-2"
            >
              {reports.network.length ? (
                reports.network.map((item) => (
                  <StateLine
                    key={item.name}
                    title={item.name}
                    value={`${item.addresses.length} addresses`}
                    detail={item.addresses
                      .map((address) => `${address.address} (${address.scope})`)
                      .join(", ")}
                  />
                ))
              ) : (
                <p className="text-sm text-muted-foreground">
                  No eligible network interfaces reported.
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Go doctor & maintenance</CardTitle>
          <CardDescription>
            On-demand Go diagnostics; neither status reads nor mounting this tab
            performs network probes. Remediations are descriptive and require
            their own authorization.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("doctor")}
            >
              <SearchCheck data-icon="inline-start" />
              Run Go doctor
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("services")}
            >
              List runtime services
            </Button>
            <Button size="sm" variant="outline" onClick={onOpenMaintenance}>
              Updates & maintenance
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!loaded || !!busy}
              onClick={() => {
                if (!navigator.clipboard?.writeText) {
                  setError("Clipboard is unavailable")
                  return
                }
                void navigator.clipboard
                  .writeText(
                    JSON.stringify(
                      {
                        schema: 1,
                        source: "Go and native",
                        target: targetId,
                        run: runId,
                        evidence,
                        doctor: reports.doctor,
                        services: reports.services,
                        tools: reports.tools?.map((tool) => ({
                          name: tool.name,
                          workspaceScoped: tool.workspaceScoped,
                        })),
                        operations: reports.operations,
                      },
                      null,
                      2
                    )
                  )
                  .then(() => toast.success("Safe diagnostics copied"))
                  .catch(() => setError("Unable to copy sanitized diagnostics"))
              }}
            >
              <ClipboardCopy data-icon="inline-start" />
              Copy safe diagnostics
            </Button>
          </div>
          {reports.doctor && (
            <>
              <StateLine
                title="Go doctor"
                value={
                  reports.doctor.healthy ? "Reported healthy" : "Attention"
                }
                detail={
                  reports.doctor.warnings +
                  " warnings, " +
                  reports.doctor.errors +
                  " errors"
                }
              />
              <div className="grid gap-2 sm:grid-cols-2">
                {reports.doctor.checks.map((check) => (
                  <StateLine
                    key={check.id}
                    title={check.id}
                    value={check.state}
                    detail={
                      check.domain +
                      " · " +
                      check.severity +
                      (check.remediations.length
                        ? " · remedies: " +
                          check.remediations
                            .map((r) => r.operation || r.id)
                            .join(", ")
                        : "")
                    }
                  />
                ))}
              </div>
            </>
          )}
          {reports.services && (
            <>
              <p className="text-xs font-medium">
                Go service inventory ·{" "}
                {reports.services.pidObserved
                  ? "PID checked"
                  : "PID unobserved"}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {reports.services.services.map((name) => (
                  <Badge variant="outline" key={name}>
                    {name}
                  </Badge>
                ))}
              </div>
              {!reports.services.services.length && (
                <p className="text-xs text-muted-foreground">
                  No active service names returned.
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Canonical tools catalog</CardTitle>
          <CardDescription>
            Tools and operations are listed from the current Go owner. No tool
            execution is performed.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("tools")}
            >
              Load Go tools
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!eligible || !!busy}
              onClick={() => void run("operations")}
            >
              Inspect operation authorization
            </Button>
          </div>
          {reports.tools && (
            <>
              <Input
                aria-label="Filter Go tools"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder="Filter tools"
              />
              <p className="text-xs text-muted-foreground">
                {filtered.length} / {reports.tools.length} tools
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                {filtered.map((tool) => (
                  <StateLine
                    key={tool.name}
                    title={tool.title || tool.name}
                    value={tool.name}
                    detail={tool.description}
                  />
                ))}
              </div>
            </>
          )}
          {reports.operations && (
            <div className="grid gap-2 sm:grid-cols-2">
              {reports.operations.map((op) => (
                <StateLine
                  key={op.id}
                  title={op.id}
                  value={op.ready ? "Available" : "Unavailable"}
                  detail={
                    op.kind +
                    " · " +
                    op.risk +
                    (op.unavailableReason ? " · " + op.unavailableReason : "")
                  }
                />
              ))}
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            Workspace-scoped operations require an explicit workspace in their
            dedicated management screens. Missing native catalog capabilities
            are not offered as actions.
          </p>
        </CardContent>
      </Card>
    </section>
  )
}
