import { X } from "lucide-react"

import { DetailSummary } from "@/components/display/detail-row"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/ui/localmode/copy-button"
import { ToolApproval } from "@/components/ui/localmode/tool-approval"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import type { ApprovalRequest } from "@/lib/api-types"
import { formatUserTime } from "@/lib/user-time"

import type { OperatorBinding } from "../client"
import { ApprovalExplanation } from "./explanation"

export function ApprovalInspectContent({
  request: detail,
  targetId,
  binding,
  active = false,
}: {
  request: ApprovalRequest
  targetId?: string
  binding?: OperatorBinding
  active?: boolean
}) {
  return (
    <Tabs defaultValue="overview">
      <DetailTabsList>
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="request">Request</TabsTrigger>
        <TabsTrigger value="metadata">Metadata</TabsTrigger>
        {targetId && <TabsTrigger value="explanation">Explanation</TabsTrigger>}
        <TabsTrigger value="raw">Raw</TabsTrigger>
      </DetailTabsList>
      <TabsContent className="mt-4" value="overview">
        <div className="mb-3">
          {detail.status === "approved" || detail.status === "denied" ? (
            <ToolApproval
              toolName={detail.target_tool || detail.title}
              decision={detail.status === "approved" ? "approved" : "rejected"}
            />
          ) : (
            <SemanticStatusBadge status={detail.status} />
          )}
        </div>
        <DetailSummary
          items={[
            { label: "Title", value: detail.title || "-" },
            {
              label: "Tool",
              value: detail.target_tool || "-",
              mono: true,
            },
            {
              label: "Command",
              value: detail.command || "-",
              mono: true,
            },
            { label: "Reason", value: detail.reason || "-" },
          ]}
        />
      </TabsContent>
      <TabsContent className="mt-4" value="request">
        <JsonViewer value={detail.arguments ?? {}} />
      </TabsContent>
      <TabsContent className="mt-4" value="metadata">
        <DetailSummary
          items={[
            {
              label: "Request",
              value: (
                <span className="inline-flex items-center gap-2 break-all">
                  {detail.id}
                  <CopyButton value={detail.id} />
                </span>
              ),
              mono: true,
            },
            {
              label: "Workspace",
              value: detail.workspace_id || "-",
              mono: true,
            },
            { label: "Source", value: detail.source || "-", mono: true },
            {
              label: "Created",
              value: formatUserTime(detail.created_at, {
                variant: "full",
                fallback: "-",
              }),
            },
            {
              label: "Expires",
              value: detail.expires_at?.startsWith("0001-01-01")
                ? "No deadline"
                : formatUserTime(detail.expires_at, {
                    variant: "full",
                    fallback: "-",
                  }),
            },
            {
              label: "Resolved",
              value: formatUserTime(detail.resolved_at, {
                variant: "full",
                fallback: "-",
              }),
            },
            {
              label: "Exact retry until",
              value: formatUserTime(detail.retry_until, {
                variant: "full",
                fallback: "-",
              }),
            },
            {
              label: "Session grant until",
              value: detail.runtime_session_grant
                ? formatUserTime(detail.grant_expires_at, {
                    variant: "full",
                    fallback: "Runtime scoped",
                  })
                : "No session grant",
            },
          ]}
        />
      </TabsContent>
      <TabsContent className="mt-4" value="raw">
        <JsonViewer value={detail} />
      </TabsContent>
      {targetId && (
        <TabsContent className="mt-4" value="explanation">
          <ApprovalExplanation
            id={detail.id}
            targetId={targetId}
            binding={binding ?? {}}
            active={active}
          />
        </TabsContent>
      )}
    </Tabs>
  )
}

export function ApprovalInspector({
  detail,
  onClose,
  targetId,
  binding,
  active = false,
}: {
  detail: ApprovalRequest
  onClose: () => void
  targetId?: string
  binding?: OperatorBinding
  active?: boolean
}) {
  return (
    <aside
      aria-label="Approval inspect"
      data-slot="card"
      className="flex min-h-0 min-w-0 flex-col rounded-xl border bg-card p-4 shadow-sm"
    >
      <div className="mb-4 flex shrink-0 items-start justify-between gap-3 border-b pb-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Approval review</h2>
          <p className="mt-1 text-xs break-all text-muted-foreground">
            {detail.id}
          </p>
        </div>
        <Button
          size="icon-sm"
          variant="outline"
          onClick={onClose}
          aria-label="Close approval inspect"
          title="Close approval inspect"
        >
          <X className="size-4" />
        </Button>
      </div>
      <ScrollArea
        aria-label="Approval inspector content"
        className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
      >
        <ApprovalInspectContent
          request={detail}
          targetId={targetId}
          binding={binding}
          active={active}
        />
      </ScrollArea>
    </aside>
  )
}
