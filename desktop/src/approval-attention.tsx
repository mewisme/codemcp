import { ArrowUpRight, ShieldCheck } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { DetailRow } from "@/components/display/detail-row"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import { ResponsiveDialog } from "@/components/display/responsive-dialog"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import type { ApprovalRequest } from "@/lib/api-types"
import { focusDesktopForApproval } from "@/lib/desktop-approval-notification"

import { ApprovalRequestSummary } from "./approval-request-summary"
import { listOperatorRequests, resolveOperatorRequest } from "./operator/client"

const APPROVAL_RESPONSE_TIMEOUT_MS = 15_000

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
  /** The native WebView must be parked before this React dialog is mounted. */
  presentationReady?: boolean
  onOpenChange: (open: boolean) => void
  onReview?: (workspaceId: string, requestId: string) => void
}

/** Runtime-bound approval attention stays mounted regardless of the active page. */
export function DesktopApprovalAttention({
  connected,
  targetId,
  generation,
  runId,
  presentationReady = true,
  onOpenChange,
  onReview,
}: DesktopApprovalAttentionProps) {
  const [pending, setPending] = useState<ApprovalRequest[]>([])
  const [dismissed, setDismissed] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<"approve" | "deny" | "">("")
  const [error, setError] = useState("")
  const [now, setNow] = useState(() => Date.now())
  const epoch = useRef(0)
  const decisionAttempt = useRef(0)
  const seen = useRef(new Set<string>())
  const current =
    pending.find((request) => !dismissed.includes(request.id)) ?? null
  const currentId = current?.id
  const noDeadline =
    !current?.expires_at || current.expires_at.startsWith("0001-01-01")
  const expiry = current ? Date.parse(current.expires_at) : NaN
  const remaining = Number.isFinite(expiry)
    ? Math.max(0, Math.ceil((expiry - now) / 1000))
    : 0
  const countdown = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`

  useEffect(() => {
    epoch.current++
    decisionAttempt.current++
    seen.current.clear()
    // Switching runtimes invalidates the previous target's requests immediately.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPending([])
    setDismissed([])
    setOpen(false)
    setBusy("")
    setError("")
    onOpenChange(false)
    // A connected target may briefly lack a bound run_id during reconnect.
    // Listing is read-only and still fenced by target/generation; do not
    // silently drop pending approvals while the session binding catches up.
    if (!connected || !targetId) return
    let disposed = false
    let busy = false
    const poll = async () => {
      if (busy || disposed) return
      busy = true
      try {
        const result = await listOperatorRequests(targetId, {
          generation,
          runId: runId || undefined,
        })
        if (disposed) return
        const next = result.filter((request) => request.status === "pending")
        const fresh = next.filter((request) => !seen.current.has(request.id))
        next.forEach((request) => seen.current.add(request.id))
        setNow(Date.now())
        setPending(next)
        if (fresh.length) {
          // On reconnect, pending approvals also require attention: a request
          // may have arrived while this Desktop client was unavailable.
          const first = fresh[0]
          void focusDesktopForApproval(
            first.target_tool || "Tool",
            first.workspace_id || "Workspace"
          )
          // The approval dialog opens immediately and contains the same
          // request title, context and actions. A second Sonner warning would
          // repeat information already in the foreground.
          setOpen(true)
        }
      } catch {
        // Keep the last actionable snapshot and retry after transient disconnects.
      } finally {
        busy = false
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 1500)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [connected, targetId, generation, runId, onOpenChange])

  useEffect(() => {
    if (!currentId) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [currentId])

  const dismiss = () => {
    if (!current) return
    // Closing an attention dialog must never wait for a stalled IPC call.
    // The request itself remains pending in the runtime until resolved there.
    decisionAttempt.current++
    setDismissed((existing) => [...existing, current.id])
    setBusy("")
    setError("")
  }

  const resolve = async (decision: "approve" | "deny") => {
    if (
      !current ||
      busy ||
      !connected ||
      !targetId ||
      !runId ||
      (!noDeadline && Date.parse(current.expires_at) <= Date.now())
    )
      return
    const id = current.id
    const activeEpoch = epoch.current
    const attempt = ++decisionAttempt.current
    const isCurrentAttempt = () =>
      epoch.current === activeEpoch && decisionAttempt.current === attempt
    setBusy(decision)
    setError("")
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
      toast.success(
        decision === "approve" ? "Request approved" : "Request denied"
      )
    } catch (cause) {
      if (isCurrentAttempt())
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (isCurrentAttempt()) setBusy("")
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
      onOpenChange={(next) => {
        if (!next) dismiss()
      }}
      title="Approval required"
      description="A tool is waiting for permission to continue."
      footer={
        <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          {onReview ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onReview(current.workspace_id, current.id)
                setOpen(false)
              }}
            >
              Review full details{" "}
              <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
            </Button>
          ) : (
            <span />
          )}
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
        <p className="mt-3 text-sm font-medium break-words">{current.title}</p>
      )}
      {expiryPassed && (
        <p role="status" className="mt-3 text-xs text-destructive">
          This request has expired. Decisions are no longer available.
        </p>
      )}
      {!runId ? (
        <Alert className="mt-3" role="status">
          <AlertDescription>
            Runtime session binding is pending. Review the request in Approvals;
            decisions become available when the session reconnects.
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
            value={noDeadline ? "No deadline" : current.expires_at}
          />
        </TabsContent>
      </Tabs>
    </ResponsiveDialog>
  )
}
