import { ShieldCheck } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { DetailRow } from "@/components/display/detail-row"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import { ResponsiveDialog } from "@/components/display/responsive-dialog"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { ApprovalRequest } from "@/lib/api-types"
import { focusDesktopForApproval } from "@/lib/desktop-approval-notification"
import { formatUserTime } from "@/lib/user-time"

import { listOperatorRequests, resolveOperatorRequest } from "../client"
import { ApprovalRequestSummary } from "./request-summary"

const APPROVAL_RESPONSE_TIMEOUT_MS = 15_000

function activePendingRequests(requests: ApprovalRequest[], now: number) {
  return requests
    .filter(
      (request) =>
        request.status === "pending" &&
        (!request.expires_at ||
          request.expires_at.startsWith("0001-01-01") ||
          Date.parse(request.expires_at) > now)
    )
    .sort((a, b) => {
      const aTime = Date.parse(a.created_at)
      const bTime = Date.parse(b.created_at)
      const order =
        (Number.isFinite(aTime) ? aTime : 0) -
        (Number.isFinite(bTime) ? bTime : 0)
      return order || a.id.localeCompare(b.id)
    })
}

async function awaitApprovalResponse(promise: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Approval response timed out. Check the request status before retrying."
              )
            ),
          APPROVAL_RESPONSE_TIMEOUT_MS
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface DesktopApprovalAttentionProps {
  connected: boolean
  targetId: string
  generation?: number
  runId?: string
  statusSignal?: string
  /** The native WebView must be parked before this React dialog is mounted. */
  presentationReady?: boolean
  onOpenChange: (open: boolean) => void
}

/** Runtime-bound approval attention stays mounted regardless of the active page. */
export function DesktopApprovalAttention({
  connected,
  targetId,
  generation,
  runId,
  statusSignal,
  presentationReady = true,
  onOpenChange,
}: DesktopApprovalAttentionProps) {
  const hasStatusSignal = statusSignal !== undefined
  const [pending, setPending] = useState<ApprovalRequest[]>([])
  const [dismissed, setDismissed] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const [activeRequestId, setActiveRequestId] = useState("")
  const [busyById, setBusyById] = useState<Record<string, "approve" | "deny">>(
    {}
  )
  const [errorById, setErrorById] = useState<Record<string, string>>({})
  const [now, setNow] = useState(() => Date.now())
  const epoch = useRef(0)
  const inFlight = useRef(new Set<string>())
  const pollOnChange = useRef<(() => void) | null>(null)
  const seen = useRef(new Set<string>())
  const previousPendingCount = useRef(0)
  const queue = activePendingRequests(
    pending.filter((request) => !dismissed.includes(request.id)),
    now
  )
  const current =
    queue.find((request) => request.id === activeRequestId) ?? queue[0] ?? null
  const currentId = current?.id
  const busy = currentId ? busyById[currentId] : undefined
  const error = currentId ? errorById[currentId] : undefined
  const noDeadline =
    !current?.expires_at || current.expires_at.startsWith("0001-01-01")
  const expiry = current ? Date.parse(current.expires_at) : NaN
  const remaining = Number.isFinite(expiry)
    ? Math.max(0, Math.ceil((expiry - now) / 1000))
    : 0
  const countdown = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`

  useEffect(() => {
    epoch.current++
    inFlight.current.clear()
    seen.current.clear()
    previousPendingCount.current = 0
    // Switching runtimes invalidates the previous target's requests immediately.
    setPending([])
    setDismissed([])
    setOpen(false)
    setActiveRequestId("")
    setBusyById({})
    setErrorById({})
    onOpenChange(false)
    // A connected target may briefly lack a bound run_id during reconnect.
    // Listing is read-only and still fenced by target/generation; do not
    // silently drop pending approvals while the session binding catches up.
    if (!connected || !targetId) return
    let disposed = false
    let busy = false
    let repeat = false
    const poll = async () => {
      if (disposed) return
      if (busy) {
        if (hasStatusSignal) repeat = true
        return
      }
      busy = true
      try {
        const result = await listOperatorRequests(targetId, {
          generation,
          runId: runId || undefined,
        })
        if (disposed) return
        const next = activePendingRequests(result, Date.now())
        const fresh = next.filter((request) => !seen.current.has(request.id))
        const shouldFocus =
          previousPendingCount.current === 0 && next.length > 0
        previousPendingCount.current = next.length
        // Remember only the current authoritative queue. An approval that
        // disappears and later returns (A -> empty -> A) is fresh again.
        seen.current = new Set(next.map((request) => request.id))
        setNow(Date.now())
        setPending(next)
        if (next.length === 0) setOpen(false)
        if (fresh.length) {
          // On reconnect, pending approvals also require attention: a request
          // may have arrived while this Desktop client was unavailable.
          if (shouldFocus) {
            const first = next[0]
            void focusDesktopForApproval(
              first.target_tool || "Tool",
              first.workspace_id || "Workspace"
            )
          }
          // The approval dialog opens immediately and contains the same
          // request title, context and actions. A second Sonner warning would
          // repeat information already in the foreground.
          setOpen(true)
        }
      } catch {
        // Keep the last actionable snapshot and retry after transient disconnects.
      } finally {
        busy = false
        if (repeat && !disposed) {
          repeat = false
          queueMicrotask(() => void poll())
        }
      }
    }
    pollOnChange.current = () => void poll()
    void poll()
    const timer = window.setInterval(
      () => void poll(),
      hasStatusSignal ? 30000 : 1500
    )
    return () => {
      disposed = true
      pollOnChange.current = null
      window.clearInterval(timer)
    }
  }, [connected, targetId, generation, runId, onOpenChange, hasStatusSignal])

  useEffect(() => {
    if (statusSignal !== undefined) pollOnChange.current?.()
  }, [statusSignal])

  useEffect(() => {
    if (!pending.length) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pending.length])

  useEffect(() => {
    if (queue.length === 0) previousPendingCount.current = 0
  }, [queue.length])

  const resolve = async (decision: "approve" | "deny") => {
    if (
      !current ||
      (currentId && inFlight.current.has(currentId)) ||
      !connected ||
      !targetId ||
      !runId ||
      (!noDeadline && Date.parse(current.expires_at) <= Date.now())
    )
      return
    const id = current.id
    const activeEpoch = epoch.current
    const isCurrentAttempt = () => epoch.current === activeEpoch
    inFlight.current.add(id)
    setBusyById((state) => ({ ...state, [id]: decision }))
    setErrorById((state) => ({ ...state, [id]: "" }))
    try {
      await awaitApprovalResponse(
        resolveOperatorRequest(targetId, id, decision, "", {
          generation,
          runId,
        })
      )
      if (!isCurrentAttempt()) return
      setPending((existing) => existing.filter((request) => request.id !== id))
      setDismissed((existing) => [...existing, id])
      setActiveRequestId((selected) => (selected === id ? "" : selected))
      toast.success(
        decision === "approve" ? "Request approved" : "Request denied"
      )
    } catch (cause) {
      if (isCurrentAttempt())
        setErrorById((state) => ({
          ...state,
          [id]: cause instanceof Error ? cause.message : String(cause),
        }))
    } finally {
      if (isCurrentAttempt()) {
        inFlight.current.delete(id)
        setBusyById((state) => {
          const next = { ...state }
          delete next[id]
          return next
        })
      }
    }
  }

  const expiryPassed = !noDeadline && remaining <= 0
  useEffect(() => {
    onOpenChange(open && Boolean(currentId))
  }, [open, currentId, onOpenChange])
  useEffect(() => () => onOpenChange(false), [onOpenChange])

  if (!current || !open || !presentationReady) return null

  return (
    <ResponsiveDialog
      open
      onOpenChange={() => {
        // A pending approval must not be dismissed without a runtime decision.
      }}
      dismissible={false}
      showCloseButton={false}
      title="Approval required"
      description={`${queue.length} tool ${queue.length === 1 ? "request is" : "requests are"} waiting for permission.`}
      footer={
        <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="outline"
              disabled={Boolean(busy) || !runId || expiryPassed}
              onClick={() => void resolve("deny")}
            >
              {busy === "deny" ? "Denying..." : "Deny"}
            </Button>
            <Button
              disabled={Boolean(busy) || !runId || expiryPassed}
              onClick={() => void resolve("approve")}
            >
              <ShieldCheck data-icon="inline-start" />{" "}
              {busy === "approve" ? "Approving..." : "Approve"}
            </Button>
          </div>
        </div>
      }
    >
      <Tabs
        value={currentId}
        onValueChange={setActiveRequestId}
        className="min-w-0"
      >
        {queue.length > 1 ? (
          <TabsList
            variant="line"
            aria-label="Pending approval requests"
            className="h-auto max-w-full min-w-0 justify-start overflow-x-auto rounded-none border-b bg-transparent pb-1"
          >
            {queue.map((request, index) => (
              <TabsTrigger
                key={request.id}
                value={request.id}
                className="max-w-52 min-w-0 flex-none shrink-0"
                title={`${request.title || request.target_tool} · ${request.workspace_id}`}
              >
                <span className="truncate">
                  {index + 1} · {request.target_tool}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        ) : null}
        <TabsContent value={currentId} className="min-w-0 pt-2">
          <ApprovalRequestSummary
            tool={current.target_tool}
            workspace={current.workspace_id}
            countdown={
              noDeadline
                ? "No deadline"
                : expiryPassed
                  ? "Expired"
                  : `${countdown} remaining`
            }
            urgent={!noDeadline && remaining <= 10}
          />
          {current.title && current.title !== current.target_tool && (
            <p className="mt-3 text-sm font-medium break-words">
              {current.title}
            </p>
          )}
          {expiryPassed && (
            <p role="status" className="mt-3 text-xs text-destructive">
              This request has expired. Decisions are no longer available.
            </p>
          )}
          {!runId ? (
            <Alert className="mt-3" role="status">
              <AlertDescription>
                Runtime session binding is pending. Decisions become available
                when the session reconnects.
              </AlertDescription>
            </Alert>
          ) : null}
          {error ? (
            <Alert variant="destructive" className="mt-3" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <Tabs key={current.id} defaultValue="request" className="mt-4">
            <DetailTabsList>
              <TabsTrigger value="request">Request</TabsTrigger>
              <TabsTrigger value="context">Context</TabsTrigger>
            </DetailTabsList>
            <TabsContent value="request" className="mt-3">
              <JsonViewer value={current.arguments ?? {}} />
            </TabsContent>
            <TabsContent
              value="context"
              className="mt-3 divide-y rounded-xl border px-4"
            >
              <DetailRow label="Tool" value={current.target_tool} mono />
              <DetailRow label="Workspace" value={current.workspace_id} mono />
              <DetailRow label="Request" value={current.id} mono />
              <DetailRow label="Source" value={current.source || "-"} mono />
              {current.command ? (
                <DetailRow label="Command" value={current.command} mono />
              ) : null}
              {current.guard_code || current.guard_reason ? (
                <DetailRow
                  label="Guard"
                  value={current.guard_reason || current.guard_code || "-"}
                />
              ) : null}
              <DetailRow
                label="Expires"
                value={
                  noDeadline
                    ? "No deadline"
                    : formatUserTime(current.expires_at, { variant: "full" })
                }
              />
            </TabsContent>
          </Tabs>
        </TabsContent>
      </Tabs>
    </ResponsiveDialog>
  )
}
