import { RefreshCw, Settings2, Wrench } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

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
import { Skeleton } from "@/components/ui/skeleton"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import type { StatusSyncTarget } from "@/runtime/status-sync"

import { useRuntimeComponentObservation } from "./runtime-components-presentation"
import {
  changeTelemetry,
  type NotificationsSnapshot,
  type ObservabilityBinding,
  readObservability,
  readTelemetryDetails,
  signal,
  type TelegramSnapshot,
  type TelemetryDetails,
  type TelemetrySnapshot,
} from "./runtime-observability-model"

function StatusRow({
  label,
  value,
  reason,
}: {
  label: string
  value: string
  reason?: string
}) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 rounded-md border p-3">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-medium">{label}</span>
        {reason && (
          <span className="text-xs text-muted-foreground">{reason}</span>
        )}
      </div>
      <Badge variant="outline" className="shrink-0">
        {value}
      </Badge>
    </div>
  )
}
const serviceRows = [
  ["service:approval-notifications", "Approval notification coordinator"],
  ["service:completion-notifications", "Completion hook registration"],
  ["service:background-notifications", "Background notification bridge"],
  ["service:notifications", "Shared Go notification provider coordinator"],
] as const
const telegramRows = [
  ["service:telegram", "Telegram bot worker"],
  ["service:telegram-topics", "Telegram topic routing"],
  ["service:telegram-logs-mini-app", "Telegram Logs Mini App"],
  ["service:telegram-pairing", "Telegram pairing"],
] as const

function CanonicalRows({
  snapshot,
  entries,
  stale,
}: {
  snapshot: RuntimeStatusSnapshot | null
  entries: ReadonlyArray<readonly [string, string]>
  stale: boolean
}) {
  return (
    <div
      role="group"
      className="grid gap-2 sm:grid-cols-2"
      aria-label="Go owner component status"
    >
      {entries.map(([id, label]) => {
        const target: StatusSyncTarget | undefined = snapshot?.targets[id]
        const current = signal(target)
        return (
          <StatusRow
            key={id}
            label={label}
            value={stale && target ? "stale" : current.state}
            reason={
              (stale && target
                ? "Last observed: " + current.state
                : current.reason) +
              " · " +
              (target?.owner ?? "Go owner not observed")
            }
          />
        )
      })}
    </div>
  )
}
function TelegramDetail({ detail }: { detail: TelegramSnapshot }) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <StatusRow
        label="Bot setup"
        value={
          !detail.enabled
            ? "Disabled"
            : !detail.configured
              ? "Unconfigured"
              : detail.healthy
                ? "Healthy"
                : detail.running
                  ? "Not ready"
                  : "Stopped"
        }
      />
      <StatusRow
        label="Polling worker"
        value={detail.running ? "Running" : "Not running"}
      />
      <StatusRow
        label="Topics capability"
        value={
          !detail.topicsEnabled
            ? "Disabled"
            : !detail.topicsSupported
              ? "Unsupported"
              : detail.topicsEffective &&
                  detail.topicStoreHealthy &&
                  !detail.topicsRepairing
                ? "Effective"
                : "Not ready"
        }
      />
      <StatusRow
        label="Topic reconciliation"
        value={
          detail.topicsRepairing
            ? "Pending"
            : detail.topicStoreHealthy
              ? "Healthy"
              : "Unknown or degraded"
        }
      />
      <StatusRow
        label="Logs Mini App"
        value={
          !detail.miniAppEnabled
            ? "Disabled"
            : !detail.miniAppAvailable
              ? "Dependency unavailable"
              : detail.miniAppEffective
                ? "Effective"
                : "Not ready"
        }
      />
    </div>
  )
}
function ProviderDetail({ detail }: { detail: NotificationsSnapshot }) {
  return (
    <div className="flex flex-col gap-2">
      <StatusRow
        label="Notification coordinator"
        value={
          detail.stopped
            ? "Stopped"
            : detail.providers.length
              ? "Provider snapshot available"
              : "Unobserved"
        }
      />
      {detail.providers.map((item) => (
        <StatusRow
          key={item.name}
          label={item.name}
          value={
            !item.enabled
              ? "Disabled"
              : !item.registered
                ? "Not registered"
                : !item.available
                  ? "Unavailable"
                  : item.health
          }
          reason={item.lastStatus ?? "No delivery event reported"}
        />
      ))}
      {!detail.providers.length && (
        <p className="text-sm text-muted-foreground">
          No Go notification provider evidence returned.
        </p>
      )}
    </div>
  )
}
export function RuntimeObservabilityPanel({
  binding,
  snapshot,
  onOpenComponents,
  onOpenConfiguration,
}: {
  binding: ObservabilityBinding
  snapshot: RuntimeStatusSnapshot
  onOpenComponents: () => void
  onOpenConfiguration: () => void
}) {
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const active =
    connected && Boolean(targetId && runId && Number.isSafeInteger(generation))
  const [data, setData] = useState<Awaited<
    ReturnType<typeof readObservability>
  > | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [confirm, setConfirm] = useState<boolean | null>(null)
  const [revision, setRevision] = useState(0)
  const [details, setDetails] = useState<TelemetryDetails | null>(null)
  const [detailsBusy, setDetailsBusy] = useState(false)
  const epoch = useRef(0)
  const lastObserved = useRuntimeComponentObservation(snapshot)
  const canonical =
    lastObserved &&
    lastObserved.targetId === targetId &&
    lastObserved.runId === runId &&
    lastObserved.switchGeneration === generation
      ? lastObserved
      : null
  const ownerStatusStale = snapshot.phase !== "ready"

  useEffect(() => {
    const id = ++epoch.current
    const epochRef = epoch
    queueMicrotask(() => {
      if (epoch.current !== id) return
      setData(null)
      setLoading(active)
      setError("")
      setNotice("")
      setDetails(null)
      setDetailsBusy(false)
    })
    if (active) {
      void readObservability(bound)
        .then((value) => {
          if (epoch.current === id) setData(value)
        })
        .catch(() => {
          if (epoch.current === id)
            setError("Go runtime observability operation unavailable")
        })
        .finally(() => {
          if (epoch.current === id) setLoading(false)
        })
    }
    return () => {
      epochRef.current++
    }
  }, [active, bound, revision])

  async function submit(enabled: boolean) {
    if (!active || busy || !data?.telemetry) return
    const request = epoch.current
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const next = await changeTelemetry(bound, enabled)
      if (request === epoch.current) {
        setNotice(
          next.effective === enabled
            ? "Telemetry preference verified against Go status"
            : "Telemetry preference verified; an override controls the effective state"
        )
        setRevision((value) => value + 1)
      }
    } catch {
      if (request === epoch.current)
        setError("Go telemetry operation failed or was refused")
    } finally {
      if (request === epoch.current) setBusy(false)
    }
  }
  async function inspectTelemetry() {
    if (!active || busy || detailsBusy) return
    const request = epoch.current
    setDetailsBusy(true)
    setError("")
    try {
      const value = await readTelemetryDetails(bound)
      if (request === epoch.current) setDetails(value)
    } catch {
      if (request === epoch.current)
        setError("Go telemetry detail operation failed or was refused")
    } finally {
      if (request === epoch.current) setDetailsBusy(false)
    }
  }
  const telemetry: TelemetrySnapshot | null = data?.telemetry ?? null
  return (
    <section
      className="flex min-w-0 flex-col gap-3 p-3"
      aria-label="Runtime telemetry and notification diagnostics"
    >
      {!active && (
        <Alert role="status">
          <AlertDescription>
            Connect the current Go runtime to inspect telemetry, notifications
            and Telegram.
          </AlertDescription>
        </Alert>
      )}
      {loading && <Skeleton className="h-16 w-full" />}
      {error && (
        <Alert role="alert" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      {data?.errors.length ? (
        <Alert role="status">
          <AlertDescription>
            No verified detail from Go for: {data.errors.join(", ")}. Other
            status evidence is unaffected.
          </AlertDescription>
        </Alert>
      ) : null}
      {canonical && ownerStatusStale && (
        <Alert role="status" data-observability-owner-stale>
          <AlertDescription>
            Go owner status is {snapshot.phase}. Showing last observed
            components as stale until the current runtime snapshot is verified.
            These observations do not authorize service actions.
          </AlertDescription>
        </Alert>
      )}
      <Card size="sm">
        <CardHeader>
          <CardTitle>Product telemetry</CardTitle>
          <CardDescription>
            Persisted preference and effective state from Go. Endpoint and
            device identity are not displayed. Status inspection never creates a
            telemetry identity.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {telemetry ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <StatusRow
                label="Preference"
                value={telemetry.persisted ? "Enabled" : "Disabled"}
              />
              <StatusRow
                label="Effective telemetry"
                value={telemetry.effective ? "Enabled" : "Disabled"}
                reason={"Source: " + telemetry.source}
              />
              <StatusRow
                label="Environment override"
                value={telemetry.environmentOverride ? "Active" : "None"}
              />
              <StatusRow
                label="Telemetry endpoint"
                value={
                  telemetry.endpointAvailable ? "Available" : "Unavailable"
                }
              />
              <StatusRow
                label="Device identity"
                value={telemetry.identityPresent ? "Present" : "Not observed"}
              />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Telemetry details are unobserved.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!active || busy || detailsBusy}
              onClick={() => void inspectTelemetry()}
            >
              {detailsBusy
                ? "Loading telemetry details"
                : "Show telemetry details"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!active || busy || !telemetry || telemetry.persisted}
              onClick={() => setConfirm(true)}
            >
              Enable telemetry
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!active || busy || !telemetry || !telemetry.persisted}
              onClick={() => setConfirm(false)}
            >
              Disable telemetry
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!active || busy}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshCw data-icon="inline-start" />
              Refresh details
            </Button>
          </div>
          {details && (
            <div
              role="region"
              aria-label="Go telemetry details"
              className="grid gap-2 sm:grid-cols-2"
            >
              <StatusRow
                label="Telemetry product"
                value={details.product || "Unobserved"}
              />
              <StatusRow
                label="Telemetry policy source"
                value={details.source}
              />
            </div>
          )}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Notification lifecycle</CardTitle>
          <CardDescription>
            Completion hook, background notification bridge and approval
            coordinator are separate Go owners. A healthy background bridge is
            not proof that completion hooks registered.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <CanonicalRows
            snapshot={canonical}
            entries={serviceRows}
            stale={ownerStatusStale}
          />
          {data?.overview && (
            <div className="grid gap-2 sm:grid-cols-2">
              <StatusRow
                label="Legacy /status approval prerequisite"
                value={
                  data.overview.notifications.approvalReady
                    ? "Ready"
                    : "Not ready"
                }
              />
              <StatusRow
                label="Legacy /status completion prerequisite"
                value={
                  data.overview.notifications.completionReady
                    ? "Ready"
                    : "Not ready"
                }
              />
            </div>
          )}
          {data?.notifications && (
            <ProviderDetail detail={data.notifications} />
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={onOpenConfiguration}>
              <Settings2 data-icon="inline-start" />
              Configure Go providers
            </Button>
            <Button size="sm" variant="outline" onClick={onOpenComponents}>
              <Wrench data-icon="inline-start" />
              Inspect & repair components
            </Button>
          </div>
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Telegram setup, topics and Logs Mini App</CardTitle>
          <CardDescription>
            Live service and worker evidence from Go, not Telegram Bot API
            polling in Desktop. Token values and authorized-user identifiers are
            never copied into diagnostics.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <CanonicalRows
            snapshot={canonical}
            entries={telegramRows}
            stale={ownerStatusStale}
          />
          {data?.overview ? (
            <TelegramDetail detail={data.overview.telegram} />
          ) : (
            <p className="text-sm text-muted-foreground">
              Telegram setup details have not been observed.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={onOpenConfiguration}>
              <Settings2 data-icon="inline-start" />
              Open Telegram configuration
            </Button>
            <Button variant="outline" size="sm" onClick={onOpenComponents}>
              <Wrench data-icon="inline-start" />
              Review Telegram repair
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Bot token replacement and authorized user setup use the canonical Go
            configuration workflow. Service restart is offered only when the
            existing Components controller verifies a current Go revision,
            target/run and restart permission.
          </p>
        </CardContent>
      </Card>
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(opened) => {
          if (!opened) setConfirm(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Confirm telemetry preference change
            </AlertDialogTitle>
            <AlertDialogDescription>
              The selected Go runtime will update its persisted telemetry
              preference. An environment override may keep the effective state
              unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const selected = confirm
                setConfirm(null)
                if (selected !== null) void submit(selected)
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
