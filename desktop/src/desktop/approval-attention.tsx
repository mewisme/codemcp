import { useEffect, useMemo, useRef, useState } from "react"
import { ShieldCheck } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { DetailRow } from "@/components/display/detail-row"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { ResponsiveDialog } from "@/components/display/responsive-dialog"
import { JsonViewer } from "@/components/display/json-viewer"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { focusDesktopForApproval } from "@/lib/desktop-approval-notification"
import type { ApprovalRequest } from "@/lib/api-types"
import { listOperatorRequests, resolveOperatorRequest } from "./operator/client"
import { useNativeOverlayFallback, useNativeOverlaySurface } from "./native-overlay-provider"
import type { NativeOverlaySurface } from "./native-overlay-model"

const APPROVAL_RESPONSE_TIMEOUT_MS = 15_000

async function awaitApprovalResponse(promise: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Approval response timed out. Check the request status before retrying.")),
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
  onOpenChange: (open: boolean) => void
  onReview?: (workspaceId: string, requestId: string) => void
}

/** Runtime-bound approval attention stays mounted regardless of the active page. */
export function DesktopApprovalAttention({
  connected,
  targetId,
  generation,
  runId,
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
  const nativeRequestSurfaceId = useMemo(
    () => `global-approval-${crypto.randomUUID()}`,
    // A new native action identity is mandatory for every request and runtime
    // binding. Registry session/revision alone does not fence an event between
    // the render and registration effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetId, runId, generation, currentId]
  )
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
      await awaitApprovalResponse(resolveOperatorRequest(targetId, id, decision, "", {
        generation,
        runId,
      }))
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
  const nativeSurface = useMemo<NativeOverlaySurface | null>(() => {
    if (!open || !current) return null
    return {
      id: nativeRequestSurfaceId,
      kind: "dialog",
      title: "Approval request",
      // Request titles, arguments and runtime errors may embed command input
      // or credentials. The isolated overlay presents only safe identity
      // metadata; the exact review remains in the trusted Approvals page.
      description: "Review request metadata or open full details before deciding.",
      dismissible: true,
      review: {
        requestId: current.id.slice(0, 128),
        tool: (current.target_tool || "Tool").slice(0, 180),
        workspace: (current.workspace_id || "Workspace").slice(0, 180),
        source: current.source?.slice(0, 160),
        expiresAt: noDeadline ? undefined : current.expires_at?.slice(0, 80),
        error: !runId
          ? "Runtime session binding is pending. Review details in Approvals."
          : error
            ? "The runtime rejected this decision. Open Approvals for details."
            : undefined,
      },
      options: [
        { id: "review", label: "Review full details" },
        { id: "deny", label: busy === "deny" ? "Denying..." : "Deny", disabled: Boolean(busy) || expiryPassed || !runId },
        { id: "approve", label: busy === "approve" ? "Approving..." : "Approve", disabled: Boolean(busy) || expiryPassed || !runId },
      ],
    }
  }, [
    open, currentId, current?.target_tool,
    current?.workspace_id, current?.source, current?.expires_at,
    busy, error, noDeadline, expiryPassed, nativeRequestSurfaceId, runId,
  ])
  const nativePresented = useNativeOverlaySurface(nativeSurface, (action) => {
    if (action === "dismiss") dismiss()
    if (action === "review" && current) {
      onReview?.(current.workspace_id, current.id)
      setOpen(false)
    }
    if (action === "approve" || action === "deny") void resolve(action)
  })
  const fallbackVisible = useNativeOverlayFallback(
    nativeSurface?.id ?? null,
    nativePresented
  )

  useEffect(() => {
    onOpenChange(open && Boolean(currentId) && fallbackVisible)
  }, [open, currentId, fallbackVisible, onOpenChange])
  useEffect(() => () => onOpenChange(false), [onOpenChange])

  if (!current || !open || !fallbackVisible) return null

  return (
    <ResponsiveDialog
      open
      onOpenChange={(next) => {
        if (!next) dismiss()
      }}
      title="Approval request"
      description="Review details and decide before the request expires."
      wide
      footer={
        <>
          <Button
            variant="outline"
            disabled={Boolean(busy) || !runId || (!noDeadline && remaining <= 0)}
            onClick={() => void resolve("deny")}
          >
            {busy === "deny" ? "Denying..." : "Deny"}
          </Button>
          <Button
            disabled={Boolean(busy) || !runId || (!noDeadline && remaining <= 0)}
            onClick={() => void resolve("approve")}
          >
            <ShieldCheck /> {busy === "approve" ? "Approving..." : "Approve"}
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant={!noDeadline && remaining <= 10 ? "destructive" : "secondary"}
        >
          <span role="timer" aria-label="Approval time remaining">
            {noDeadline
              ? "No deadline"
              : remaining > 0
                ? `${countdown} remaining`
                : "Expired"}
          </span>
        </Badge>
        <span className="min-w-0 text-sm font-medium break-words">
          {current.title || current.target_tool}
        </span>
      </div>
      <p className="mt-2 text-xs break-all text-muted-foreground">
        {current.target_tool} · {current.workspace_id}
      </p>
      {!runId ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          Runtime session binding is pending. Review the request in Approvals;
          decisions become available when the session reconnects.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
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
