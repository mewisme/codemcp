import { useEffect, useRef, useState } from "react"
import { ShieldCheck } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ResponsiveDialog } from "@/components/display/responsive-dialog"
import { JsonViewer } from "@/components/display/json-viewer"
import { notifyDesktopApproval } from "@/lib/desktop-approval-notification"
import type { ApprovalRequest } from "@/lib/api"
import { listOperatorRequests } from "./operator/client"

export interface DesktopApprovalAttentionProps {
  connected: boolean
  targetId: string
  generation?: number
  runId?: string
  onOpenChange: (open: boolean) => void
  onReview: (request: ApprovalRequest) => void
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
  const seen = useRef(new Set<string>())
  const current =
    pending.find((request) => !dismissed.includes(request.id)) ?? null

  useEffect(() => {
    seen.current.clear()
    setPending([])
    setDismissed([])
    setOpen(false)
    onOpenChange(false)
    if (!connected || !targetId || !runId) return
    let disposed = false
    let busy = false
    const poll = async () => {
      if (busy || disposed) return
      busy = true
      try {
        const result = await listOperatorRequests(targetId, {
          generation,
          runId,
        })
        if (disposed) return
        const next = result.filter((request) => request.status === "pending")
        const fresh = next.filter((request) => !seen.current.has(request.id))
        next.forEach((request) => seen.current.add(request.id))
        setPending(next)
        if (fresh.length) {
          // On reconnect, pending approvals also require attention: a request
          // may have arrived while this Desktop client was unavailable.
          const first = fresh[0]
          void notifyDesktopApproval(
            first.target_tool || "Tool",
            first.workspace_id || "Workspace"
          )
          toast.warning("Control approval requested", {
            description: first.title || first.target_tool,
            duration: 10000,
            action: {
              label: "Review",
              onClick: () => {
                setOpen(false)
                onReview(first)
              },
            },
          })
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
  }, [connected, targetId, generation, runId, onOpenChange, onReview])

  useEffect(() => {
    const visible = open && Boolean(current)
    onOpenChange(visible)
  }, [open, current?.id, onOpenChange])
  useEffect(() => () => onOpenChange(false), [onOpenChange])

  if (!current || !open) return null
  const dismiss = () => {
    setDismissed((existing) => [...existing, current.id])
    setOpen(true)
  }
  return (
    <ResponsiveDialog
      open
      onOpenChange={(next) => {
        if (!next) dismiss()
      }}
      title="Approval request"
      description="A runtime operation requires review."
      wide
      footer={
        <>
          <Button variant="outline" onClick={dismiss}>
            Later
          </Button>
          <Button
            onClick={() => {
              setOpen(false)
              onReview(current)
            }}
          >
            <ShieldCheck /> Review request
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">Pending</Badge>
        <span className="min-w-0 text-sm font-medium break-words">
          {current.title || current.target_tool}
        </span>
      </div>
      <div className="mt-3 grid gap-2 text-xs text-muted-foreground">
        <span>Tool: {current.target_tool}</span>
        <span className="break-all">Workspace: {current.workspace_id}</span>
        <span className="break-all">Request: {current.id}</span>
      </div>
      <div className="mt-4">
        <JsonViewer value={current.arguments ?? {}} />
      </div>
    </ResponsiveDialog>
  )
}
