import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ShieldCheck } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ResponsiveDialog } from "@/components/display/responsive-dialog"
import { DetailRow } from "@/components/display/detail-row"
import { JsonViewer } from "@/components/display/json-viewer"
import { RequestExplanation } from "@/components/approvals/request-explanation"
import { notifyDesktopApproval } from "@/lib/desktop-approval-notification"
import { adminApi, type ApprovalRequest } from "@/lib/api"
import { streamApprovals } from "@/lib/approval-stream"

const reconnectDelay = 1000

export function RequestApprovalHost() {
  const [requests, setRequests] = useState<ApprovalRequest[]>([])
  const [selected, setSelected] = useState<ApprovalRequest | null>(null)
  const [busy, setBusy] = useState<"approve" | "deny" | "">("")
  const [error, setError] = useState("")
  const [explanationRevision, setExplanationRevision] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const retryTimer = useRef<number | null>(null)
  const notified = useRef(new Set<string>())

  const applyRequests = useCallback((next: ApprovalRequest[]) => {
    setRequests(next)
    setSelected((current) => {
      const currentID = current?.id
      if (currentID)
        return next.find((item) => item.id === currentID) ?? next[0] ?? null
      return next[0] ?? null
    })
  }, [])

  const refresh = useCallback(async () => {
    try {
      const next = await adminApi.approvalRequests("pending")
      applyRequests(next)
      setError("")
    } catch (value) {
      setError(errorText(value))
    }
  }, [applyRequests])

  const removeRequest = useCallback((id: string) => {
    setRequests((current) => {
      const next = current.filter((item) => item.id !== id)
      setSelected((selectedRequest) => {
        if (selectedRequest?.id !== id) return selectedRequest
        return next[0] ?? null
      })
      return next
    })
    notified.current.delete(id)
  }, [])

  const focusRequest = useCallback(
    async (id: string) => {
      try {
        const detail = await adminApi.approvalRequest(id)
        if (detail.status !== "pending") return
        setRequests((current) =>
          current.some((item) => item.id === detail.id)
            ? current.map((item) => (item.id === detail.id ? detail : item))
            : [detail, ...current]
        )
        setSelected(detail)
      } catch {
        await refresh()
      }
    },
    [refresh]
  )

  useEffect(() => {
    const timer = window.setInterval(() => {
      const nextNow = Date.now()
      setNow(nextNow)
      setRequests((current) => {
        const next = current.filter((item) => {
          const expiry = new Date(item.expires_at).getTime()
          return !Number.isFinite(expiry) || expiry > nextNow
        })
        if (next.length !== current.length)
          setSelected((selectedRequest) =>
            selectedRequest &&
            next.some((item) => item.id === selectedRequest.id)
              ? selectedRequest
              : (next[0] ?? null)
          )
        return next
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let stopped = false
    async function connect() {
      try {
        await streamApprovals(controller.signal, {
          onReady: (snapshot) => {
            applyRequests(snapshot.requests)
            setError("")
          },
          onEvent: (event) => {
            const requestID = event.request_id
            if (
              event.name === "approval.explanation.ready" ||
              event.name === "approval.explanation.failed"
            )
              setExplanationRevision((value) => value + 1)
            if (
              event.name === "approval.pending" &&
              requestID &&
              !notified.current.has(requestID)
            ) {
              notified.current.add(requestID)
              void notifyDesktopApproval(
                event.target_tool ?? "Tool",
                event.workspace_id ?? "Workspace"
              )
              toast.warning("Control approval requested", {
                description: `${event.target_tool} · ${event.workspace_id}`,
                duration: 10000,
                action: {
                  label: "Review",
                  onClick: () => void focusRequest(requestID),
                },
              })
              void focusRequest(requestID)
              return
            }
            if (
              requestID &&
              event.subject === "request" &&
              [
                "approval.approved",
                "approval.denied",
                "approval.expired",
                "approval.cancelled",
                "approval.claimed",
              ].includes(event.name)
            ) {
              removeRequest(requestID)
            }
          },
        })
      } catch (value) {
        if (controller.signal.aborted || stopped) return
        setError(errorText(value))
        retryTimer.current = window.setTimeout(
          () => void connect(),
          reconnectDelay
        )
      }
    }
    void connect()
    return () => {
      stopped = true
      controller.abort()
      if (retryTimer.current !== null) window.clearTimeout(retryTimer.current)
    }
  }, [applyRequests, focusRequest, removeRequest])

  const position = useMemo(
    () =>
      selected ? requests.findIndex((item) => item.id === selected.id) + 1 : 0,
    [requests, selected]
  )
  const remaining = selected ? remainingSeconds(selected.expires_at, now) : 0

  async function resolve(action: "approve" | "deny") {
    if (!selected || busy) return
    setBusy(action)
    setError("")
    try {
      if (action === "approve") await adminApi.approveRequest(selected.id)
      else await adminApi.denyRequest(selected.id)
      removeRequest(selected.id)
    } catch (value) {
      setError(errorText(value))
      await refresh()
    } finally {
      setBusy("")
    }
  }

  if (!selected) return null
  return (
    <ResponsiveDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy)
          setSelected(requests.length > 1 ? requests[1] : null)
      }}
      title="Approval request"
      wide
      description={`Control approval request · ${position} of ${requests.length}`}
      footer={
        <>
          <Button
            disabled={Boolean(busy)}
            variant="outline"
            onClick={() => void resolve("deny")}
          >
            {busy === "deny" ? "Denying..." : "Deny"}
          </Button>
          <Button
            disabled={Boolean(busy) || remaining <= 0}
            onClick={() => void resolve("approve")}
          >
            <ShieldCheck />
            {busy === "approve" ? "Approving..." : "Approve"}
          </Button>
        </>
      }
    >
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border bg-muted/20 p-3">
        <Badge variant={remaining <= 10 ? "destructive" : "secondary"}>
          {remaining}s remaining
        </Badge>
        <Badge variant="outline">{selected.status}</Badge>
      </div>
      {error ? (
        <div className="mb-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}
      <div className="mb-4 divide-y rounded-xl border bg-muted/20 px-4">
        <DetailRow label="Agent title" value={selected.title || "-"} />
        {selected.command ? (
          <DetailRow label="Command" value={selected.command} mono />
        ) : null}
      </div>
      <Tabs defaultValue="overview">
        <TabsList className="w-full">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="details">Details</TabsTrigger>
        </TabsList>
        <TabsContent
          className="mt-4 divide-y rounded-xl border bg-muted/10 px-4"
          value="overview"
        >
          <DetailRow label="Workspace" value={selected.workspace_id} mono />
          <DetailRow label="Request" value={selected.id} mono />
          <DetailRow label="Tool" value={selected.target_tool} mono />
          <DetailRow label="Source" value={selected.source || "-"} mono />
          <DetailRow
            label="Guard"
            value={
              selected.guard_code ||
              selected.guard_reason ||
              "control-plane mutation"
            }
            mono
          />
          <DetailRow
            label="Expires"
            value={formatDateTime(selected.expires_at)}
          />
        </TabsContent>
        <TabsContent className="mt-4 space-y-3" value="details">
          <div>
            <div className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
              Exact arguments
            </div>
            <JsonViewer value={selected.arguments ?? {}} />
          </div>
          {selected.guard_reason ? (
            <div className="rounded-lg border p-3 text-sm">
              <div className="mb-1 font-medium">Guard reason</div>
              <div className="text-muted-foreground">
                {selected.guard_reason}
              </div>
            </div>
          ) : null}
        </TabsContent>
      </Tabs>
      <div className="mt-4">
        <RequestExplanation
          requestID={selected.id}
          revision={explanationRevision}
        />
      </div>
    </ResponsiveDialog>
  )
}

function remainingSeconds(expiresAt: string, now: number) {
  const expiry = new Date(expiresAt).getTime()
  if (!Number.isFinite(expiry)) return 0
  return Math.max(0, Math.ceil((expiry - now) / 1000))
}

function formatDateTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
