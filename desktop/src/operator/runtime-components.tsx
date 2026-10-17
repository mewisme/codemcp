import { ArrowLeft, CircleAlert, RotateCcw, Search } from "lucide-react"
import { useContext, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { StatusBadge } from "@/components/display/status-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { RuntimeClientContext } from "@/lib/runtime-client-context"
import { formatUserTime } from "@/lib/user-time"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import { DesktopRuntimeClient } from "@/runtime/runtime-client"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"

import { DesktopConfirmation } from "../shell/desktop-confirmation"
import {
  type ComponentFilter,
  componentImpact,
  componentRestartAllowed,
  componentState,
  componentStateLabel,
  componentTitle,
  restartOperationReceipt,
  restartTerminalOutcome,
  runtimeComponents,
  verifiedReadyCount,
} from "./runtime-components-model"
import { useRuntimeComponentObservation } from "./runtime-components-presentation"

type PendingAction = {
  targetId: string
  componentId: string
  runId: string
  switchGeneration: number
  revision: number
  componentGeneration: number
}
type Lifecycle = PendingAction & {
  operationId: string | null
  runGeneration: number | null
  phase: "verifying" | "unverified"
}

function statusTone(state: ReturnType<typeof componentState>) {
  if (state === "failed" || state === "unavailable") return "error"
  if (state === "degraded" || state === "running") return "warn"
  if (state === "ready") return "success"
  return "neutral"
}

export function RuntimeComponentsExplorer({
  compact = false,
  initialFilter = "all",
  observedSnapshot,
  className = "",
}: {
  compact?: boolean
  initialFilter?: ComponentFilter
  observedSnapshot?: RuntimeStatusSnapshot | null
  className?: string
}) {
  const snapshot = useRuntimeStatusSnapshot()
  const observed = useRuntimeComponentObservation(snapshot)
  const display = observedSnapshot === undefined ? observed : observedSnapshot
  const stale = snapshot.phase !== "ready"
  const client = useContext(RuntimeClientContext)
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<ComponentFilter>(initialFilter)
  const [selected, setSelected] = useState("")
  const [limit, setLimit] = useState(100)
  const [pending, setPending] = useState<PendingAction | null>(null)
  const [lifecycle, setLifecycle] = useState<Lifecycle | null>(null)
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  const rowButtons = useRef(new Map<string, HTMLButtonElement>())
  const sessionKey = `${snapshot.targetId}/${snapshot.switchGeneration}/${snapshot.runId}`
  const currentSession = useRef(sessionKey)
  const rows = useMemo(
    () => (display ? runtimeComponents(display, query, filter) : []),
    [display, query, filter]
  )
  const inventory = display ? runtimeComponents(display) : []
  const readyCount = display ? verifiedReadyCount(display) : 0
  const visibleSelected = rows.some((item) => item.id === selected)
  const detail = selected && visibleSelected ? display?.targets[selected] : null
  const backToList = () => {
    const previous = selected
    setSelected("")
    queueMicrotask(() => rowButtons.current.get(previous)?.focus())
  }
  const bound =
    snapshot.phase === "ready" && client instanceof DesktopRuntimeClient
  const canRestart = Boolean(
    detail && bound && componentRestartAllowed(snapshot, detail)
  )
  const terminal = lifecycle && restartTerminalOutcome(snapshot, lifecycle)
  const verified = terminal === "ready"

  useEffect(() => {
    currentSession.current = sessionKey
    ++epoch.current
    queueMicrotask(() => {
      setPending(null)
      setSelected("")
      setLimit(100)
      setLifecycle(null)
      setBusy(false)
    })
  }, [sessionKey])

  useEffect(() => {
    if (!lifecycle || terminal || lifecycle.phase !== "verifying") return
    const timer = setTimeout(
      () =>
        setLifecycle((current) =>
          current === lifecycle ? { ...current, phase: "unverified" } : current
        ),
      60_000
    )
    return () => clearTimeout(timer)
  }, [lifecycle, terminal])

  const askRestart = () => {
    if (
      !detail ||
      !canRestart ||
      busy ||
      (lifecycle?.phase === "verifying" && !terminal)
    )
      return
    setPending({
      targetId: snapshot.targetId,
      componentId: detail.id,
      runId: snapshot.runId,
      switchGeneration: snapshot.switchGeneration,
      revision: detail.revision,
      componentGeneration: detail.generation,
    })
  }

  const confirm = async () => {
    const action = pending
    setPending(null)
    if (!action || busy || !(client instanceof DesktopRuntimeClient)) return
    const requestEpoch = epoch.current
    const validSession = () =>
      currentSession.current ===
        `${action.targetId}/${action.switchGeneration}/${action.runId}` &&
      epoch.current === requestEpoch
    const current = snapshot.targets[action.componentId]
    if (
      !validSession() ||
      !current ||
      !componentRestartAllowed(snapshot, current) ||
      current.revision !== action.revision ||
      current.generation !== action.componentGeneration
    )
      return
    setBusy(true)
    let acknowledged = false
    try {
      const inspection = await client.syncStatus({ target: action.componentId })
      if (!validSession()) return
      const fresh = inspection.targets.find(
        (item) => item.id === action.componentId
      )
      if (
        inspection.run_id !== action.runId ||
        inspection.mode !== "full" ||
        inspection.resync_required ||
        inspection.targets.length !== 1 ||
        !fresh ||
        fresh.revision !== action.revision ||
        fresh.generation !== action.componentGeneration ||
        !componentRestartAllowed(snapshot, fresh)
      )
        throw new Error(
          "Component availability or authorization changed. Review the current status."
        )
      const receipt = await invokeDesktopRuntimeOperation<unknown>(
        "runtime.service.restart",
        { Name: action.componentId.slice("service:".length) },
        true,
        action.targetId,
        action.switchGeneration,
        action.runId
      )
      if (!validSession()) return
      acknowledged = true
      const operation = restartOperationReceipt(receipt, {
        runId: action.runId,
        runGeneration: action.switchGeneration,
        targetId: action.componentId,
        targetGeneration: action.componentGeneration,
      })
      setLifecycle({
        ...action,
        operationId: operation?.id ?? null,
        runGeneration: operation?.runGeneration ?? null,
        phase: operation ? "verifying" : "unverified",
      })
      toast.message("Service restart request acknowledged", {
        description: operation
          ? "Waiting for the exact Go operation terminal result and owner readiness."
          : "Go returned an ACK without an operation receipt. Terminal outcome is unverified.",
      })
    } catch {
      if (validSession()) {
        if (acknowledged)
          setLifecycle({
            ...action,
            operationId: null,
            runGeneration: null,
            phase: "unverified",
          })
        toast.error(
          acknowledged
            ? "Restart acknowledged, but terminal outcome could not be verified"
            : "Service restart request failed",
          {
            description:
              "Review the current Go-owned component status before retrying.",
          }
        )
      }
    } finally {
      if (validSession()) setBusy(false)
    }
  }

  const detailPanel =
    detail && visibleSelected ? (
      <div
        id="runtime-component-inspector"
        className="flex min-w-0 flex-col gap-2 p-3 text-xs"
        data-component-detail
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">Target</dt>
          <dd className="break-all">{detail.id}</dd>
          <dt className="text-muted-foreground">Phase</dt>
          <dd>{detail.phase}</dd>
          <dt className="text-muted-foreground">Health</dt>
          <dd>
            {detail.health}
            {detail.stale ? " · Stale" : ""}
          </dd>
          <dt className="text-muted-foreground">Configured</dt>
          <dd>
            {detail.configured === null
              ? "Unknown"
              : detail.configured
                ? "Yes"
                : "No"}
          </dd>
          <dt className="text-muted-foreground">Owner</dt>
          <dd className="break-all">{detail.owner}</dd>
          <dt className="text-muted-foreground">Revision</dt>
          <dd>{detail.revision}</dd>
          <dt className="text-muted-foreground">Observed</dt>
          <dd>
            {formatUserTime(detail.observed_at, {
              variant: "timeWithSeconds",
            })}
          </dd>
          {detail.operation_id && (
            <>
              <dt className="text-muted-foreground">Operation</dt>
              <dd className="break-all">{detail.operation_id}</dd>
            </>
          )}
          {detail.operation_step && (
            <>
              <dt className="text-muted-foreground">Progress</dt>
              <dd>{detail.operation_step}</dd>
            </>
          )}
        </dl>
        {detail.details && Object.keys(detail.details).length > 0 && (
          <p className="text-muted-foreground">
            {Object.entries(detail.details)
              .map(([key, value]) => `${key}: ${value}`)
              .join(" · ")}
          </p>
        )}
        {detail.reason_code && (
          <p className="flex items-center gap-1 text-muted-foreground">
            <CircleAlert className="size-3.5" /> {detail.reason_code}
          </p>
        )}
        <div className="flex items-center justify-between gap-2 border-t pt-2">
          <span className="text-muted-foreground">
            {stale
              ? "Authorization unverified until Go status refreshes"
              : !detail.actions?.length
                ? "Inspect only"
                : detail.actions
                    .map(
                      (action) =>
                        `${action.action}: ${action.allowed && action.supported ? "allowed" : "unavailable"}`
                    )
                    .join(" · ")}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canRestart ||
              busy ||
              (lifecycle?.phase === "verifying" && !terminal)
            }
            onClick={askRestart}
          >
            <RotateCcw data-icon="inline-start" /> Restart
          </Button>
        </div>
        {lifecycle?.componentId === detail.id && (
          <p role="status" data-component-verification>
            {verified
              ? "Verified terminal ready for this Go operation"
              : terminal
                ? `Go operation ended: ${terminal}. Verify owner health before retrying.`
                : lifecycle.phase === "unverified"
                  ? "Terminal outcome unverified. Inspect Go status before retrying."
                  : "Restart acknowledged; waiting for the matching Go operation terminal result."}
          </p>
        )}
      </div>
    ) : null

  return (
    <section
      aria-label="Runtime components explorer"
      data-runtime-components
      className={`flex min-h-0 w-full min-w-0 flex-col gap-3 ${className}`}
    >
      <p role="status" className="text-xs text-muted-foreground">
        {display
          ? stale
            ? `${inventory.length} last observed components · current readiness unverified (${snapshot.phase})`
            : `${inventory.length} components · ${readyCount} verified ready · ${inventory.length - readyCount} not verified ready`
          : "Go component inventory and readiness unobserved"}
      </p>
      <div className="flex min-w-0 flex-wrap gap-2">
        <div className="relative min-w-36 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            aria-label="Search runtime components"
            placeholder="Search components"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 pl-7 text-xs"
          />
        </div>
        <Select
          value={filter}
          onValueChange={(value) => setFilter(value as ComponentFilter)}
        >
          <SelectTrigger size="default" aria-label="Filter components">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All</SelectItem>
            <SelectItem value="issues">Issues</SelectItem>
            <SelectItem value="ready">Ready</SelectItem>
            <SelectItem value="running">Not ready</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="degraded">Degraded</SelectItem>
            <SelectItem value="unavailable">Unavailable</SelectItem>
            <SelectItem value="stale">Stale</SelectItem>
            <SelectItem value="unsupported">Unsupported</SelectItem>
            <SelectItem value="unknown">Unknown</SelectItem>
            <SelectItem value="disabled">Disabled</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {stale && (
        <p
          role="status"
          className="shrink-0 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          data-component-status-refreshing
        >
          {display
            ? "Displaying last observed Go status. Not current; service actions are unavailable."
            : "Component status unknown."}{" "}
          {snapshot.error ||
            "Waiting for an authenticated Go runtime snapshot."}
        </p>
      )}
      {rows.length ? (
        <div
          className="flex h-0 min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden md:flex-row"
          data-component-panes
        >
          <ScrollArea
            className={`h-full min-h-0 w-full min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full! ${!compact && detail ? "hidden md:block" : ""}`}
            data-component-list-scroll
          >
            <div className="flex w-full min-w-0 flex-col gap-1">
              {rows.slice(0, limit).map((item) => (
                <div
                  key={item.id}
                  className="min-w-0 rounded-lg border"
                  data-component-id={item.id}
                >
                  <button
                    type="button"
                    aria-label={`Inspect ${componentTitle(item)}`}
                    aria-expanded={selected === item.id}
                    aria-controls={
                      selected === item.id
                        ? "runtime-component-inspector"
                        : undefined
                    }
                    ref={(element) => {
                      if (element) rowButtons.current.set(item.id, element)
                      else rowButtons.current.delete(item.id)
                    }}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() =>
                      setSelected(selected === item.id ? "" : item.id)
                    }
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-medium">
                        {componentTitle(item)}
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {item.owner}
                      </span>
                    </span>
                    <StatusBadge
                      tone={
                        stale ? "neutral" : statusTone(componentState(item))
                      }
                    >
                      {stale
                        ? "Stale"
                        : componentStateLabel(componentState(item))}
                    </StatusBadge>
                  </button>
                  {compact && selected === item.id && detailPanel}
                </div>
              ))}
              {rows.length > limit && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setLimit((count) => count + 100)}
                >
                  Show more components ({rows.length - limit} remaining)
                </Button>
              )}
            </div>
          </ScrollArea>
          {!compact && detail && (
            <ScrollArea
              className="h-full min-h-0 w-full min-w-0 flex-1 rounded-lg border md:w-[45%]"
              data-component-inspector-scroll
            >
              <div className="flex min-w-0 items-center justify-between gap-2 border-b p-2">
                <p className="min-w-0 truncate text-xs font-semibold">
                  {componentTitle(detail)}
                </p>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Back to component list"
                  onClick={backToList}
                >
                  <ArrowLeft data-icon="inline-start" />
                  Back
                </Button>
              </div>
              {detailPanel}
            </ScrollArea>
          )}
        </div>
      ) : (
        <div
          className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-dashed px-3 py-4 text-center text-xs text-muted-foreground"
          data-component-empty
        >
          {display
            ? "No components match the current filter."
            : "Waiting for Go-owned component status. Native prerequisites do not establish component health."}
        </div>
      )}
      {!compact && (
        <p className="text-xs text-muted-foreground">
          Component actions require current Go authorization, a fresh target
          revision and explicit confirmation. Runtime-level controls remain
          separate.
        </p>
      )}
      <DesktopConfirmation
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
        title={
          pending
            ? `Restart ${pending.componentId.replace("service:", "")}?`
            : "Restart service?"
        }
        description={
          pending && snapshot.targets[pending.componentId]
            ? componentImpact(snapshot.targets[pending.componentId])
            : "This action may interrupt ongoing work. Confirm only after inspecting current status."
        }
        confirmLabel="Confirm service restart"
        disabled={
          !pending || busy || !canRestart || pending.componentId !== selected
        }
        onConfirm={() => void confirm()}
      />
    </section>
  )
}
