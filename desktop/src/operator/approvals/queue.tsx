import { RefreshCw, Search, ShieldCheck } from "lucide-react"
import { useEffect, useState } from "react"

import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import type { ApprovalRequest } from "@/lib/api-types"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../../shell/page-header-actions"
import { approvalPendingLive } from "./eligibility"

export function ApprovalQueue({
  detail,
  requests,
  loading,
  externalLoading,
  active,
  canModify,
  canReview,
  onRefresh,
  onReview,
  onDecision,
}: {
  detail: ApprovalRequest | null
  requests: readonly ApprovalRequest[]
  loading: boolean
  externalLoading?: boolean
  active: boolean
  canModify: boolean
  canReview: boolean
  onRefresh: () => void
  onReview: (request: ApprovalRequest) => void
  onDecision: (request: ApprovalRequest, decision: "approve" | "deny") => void
}) {
  const [visibleLimit, setVisibleLimit] = useState(100)
  const [query, setQuery] = useState("")
  const [statusFilter, setStatusFilter] = useState("all")
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!requests.some((request) => request.status === "pending")) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [requests])
  const filtered = requests
    .filter((item) => statusFilter === "all" || item.status === statusFilter)
    .filter((item) =>
      [item.title, item.id, item.target_tool, item.workspace_id].some((value) =>
        value?.toLowerCase().includes(query.trim().toLowerCase())
      )
    )
    .slice(0, 500)
  const visible = filtered.slice(0, visibleLimit)
  const scoped = requests

  return (
    <section
      aria-label="Desktop approvals"
      className={
        detail
          ? "hidden min-h-0 min-w-0 flex-1 flex-col gap-4 @min-[56rem]/panes:flex"
          : "flex min-h-0 min-w-0 flex-1 flex-col gap-4"
      }
    >
      <DesktopPageHeaderActions>
        <Badge variant="secondary" className="hidden sm:inline-flex">
          {scoped.length} requests
        </Badge>
        <Badge variant="outline" className="hidden md:inline-flex">
          {scoped.filter((item) => item.status === "pending").length} pending
        </Badge>
        <DesktopPageActionTooltip label="Refresh approvals">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh approvals"
            disabled={!active || loading}
            onClick={() => onRefresh()}
          >
            <RefreshCw />
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>
      <div className="flex flex-wrap gap-2">
        <InputGroup data-desktop-surface="glass" className="min-w-48 flex-1">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Search approvals"
            placeholder="Search requests, tools, workspaces…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setVisibleLimit(100)
            }}
          />
        </InputGroup>
        <NativeSelect
          data-desktop-surface="glass"
          aria-label="Filter approval status"
          className="min-w-36"
          value={statusFilter}
          onChange={(event) => {
            setStatusFilter(event.target.value)
            setVisibleLimit(100)
          }}
        >
          <NativeSelectOption value="all">All statuses</NativeSelectOption>
          {[...new Set(scoped.map((item) => item.status))]
            .sort()
            .map((status) => (
              <NativeSelectOption key={status} value={status}>
                {status}
              </NativeSelectOption>
            ))}
        </NativeSelect>
      </div>
      <ScrollArea
        aria-label="Approval request list"
        className="min-h-0 min-w-0 flex-1 rounded-lg border [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
      >
        <div className="flex min-w-0 flex-col gap-3 p-2">
          {(loading || externalLoading) && visible.length === 0 ? (
            <Skeleton className="h-24 w-full" />
          ) : null}
          {!loading && !externalLoading && visible.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ShieldCheck />
                </EmptyMedia>
                <EmptyTitle>
                  {query || statusFilter !== "all"
                    ? "No requests match these filters."
                    : "No approval requests."}
                </EmptyTitle>
                <EmptyDescription>
                  Review requests from the connected runtime appear here.
                </EmptyDescription>
              </EmptyHeader>
              {query || statusFilter !== "all" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setQuery("")
                    setStatusFilter("all")
                  }}
                >
                  Clear filters
                </Button>
              ) : null}
            </Empty>
          ) : null}
          <ItemGroup className="gap-1">
            {visible.map((request) => (
              <Item
                key={request.id}
                data-desktop-surface="glass"
                variant="outline"
                size="sm"
                className="min-w-0 gap-2 py-2"
              >
                <ItemContent className="min-w-0">
                  <ItemTitle className="flex flex-wrap items-center gap-2">
                    <span className="truncate">{request.title}</span>
                    <SemanticStatusBadge status={request.status} />
                  </ItemTitle>
                  <ItemDescription className="text-xs break-all">
                    {request.target_tool} · {request.workspace_id} ·{" "}
                    {request.id}
                  </ItemDescription>
                </ItemContent>
                <ItemActions className="shrink-0 flex-wrap justify-end">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canReview}
                    onClick={() => onReview(request)}
                  >
                    Review
                  </Button>
                  {request.status === "pending" &&
                    !approvalPendingLive(request, now) && (
                      <span className="text-xs text-destructive">
                        Deadline passed · Awaiting Go status
                      </span>
                    )}
                  {approvalPendingLive(request, now) && canModify ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => onDecision(request, "approve")}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => onDecision(request, "deny")}
                      >
                        Deny
                      </Button>
                    </>
                  ) : null}
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
          {filtered.length > visibleLimit ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setVisibleLimit((value) => Math.min(value + 100, 500))
              }
            >
              Show more approvals ({filtered.length - visibleLimit} remaining)
            </Button>
          ) : null}
        </div>
      </ScrollArea>
    </section>
  )
}
