import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft, RefreshCw, Search, ShieldCheck, X } from "lucide-react"
import { toast } from "sonner"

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
import { CopyButton } from "@/components/ui/localmode/copy-button"
import { ToolApproval } from "@/components/ui/localmode/tool-approval"
import { JsonViewer } from "@/components/display/json-viewer"
import { DetailSummary } from "@/components/display/detail-row"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { Skeleton } from "@/components/ui/skeleton"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Textarea } from "@/components/ui/textarea"
import type { ApprovalRequest } from "@/lib/api"
import { DesktopPageHeaderActions } from "../../page-header-actions"

import {
  listOperatorGrants,
  listOperatorRequests,
  resolveOperatorRequest,
  revokeOperatorGrant,
  viewOperatorRequest,
} from "../client"

export interface DesktopApprovalsPageProps {
  requests?: readonly ApprovalRequest[]
  workspaceId?: string
  focusId?: string
  targetId?: string
  generation?: number
  runId?: string
  switchGeneration: number
  connected?: boolean
  loading?: boolean
  error?: string
  onReview?: (request: ApprovalRequest) => void
  onResolve?: (
    request: ApprovalRequest,
    decision: "approve" | "deny"
  ) => Promise<void>
  onRevoke?: (request: ApprovalRequest) => Promise<void>
}

function ApprovalInspectContent({
  request: detail,
}: {
  request: ApprovalRequest
}) {
  return (
    <Tabs defaultValue="overview">
      <DetailTabsList>
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="request">Request</TabsTrigger>
        <TabsTrigger value="metadata">Metadata</TabsTrigger>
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
            <Badge variant="outline">{detail.status}</Badge>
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
            { label: "Created", value: detail.created_at || "-" },
            { label: "Expires", value: detail.expires_at || "-" },
            { label: "Resolved", value: detail.resolved_at || "-" },
          ]}
        />
      </TabsContent>
      <TabsContent className="mt-4" value="raw">
        <JsonViewer value={detail} />
      </TabsContent>
    </Tabs>
  )
}

type Decision = "approve" | "deny" | "revoke"
type Confirmation = {
  id: string
  action: Decision
  generation: number
  targetId?: string
}

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function DesktopApprovalsPage(props: DesktopApprovalsPageProps) {
  const [requests, setRequests] = useState<readonly ApprovalRequest[]>([])
  const [grants, setGrants] = useState<readonly ApprovalRequest[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [detail, setDetail] = useState<ApprovalRequest | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [reason, setReason] = useState("")
  const [pending, setPending] = useState(false)
  const [revision, setRevision] = useState(0)
  const [visibleLimit, setVisibleLimit] = useState(100)
  const [query, setQuery] = useState("")
  const [statusFilter, setStatusFilter] = useState("all")
  const epoch = useRef(0)
  const lastFocusedRequest = useRef("")
  const active = Boolean(props.connected && props.targetId)

  const load = useCallback(
    async (current: number) => {
      if (!props.targetId || !active || props.requests) return
      setLoading(true)
      try {
        const [next, nextGrants] = await Promise.all([
          listOperatorRequests(props.targetId, {
            generation: props.generation,
            runId: props.runId,
          }),
          listOperatorGrants(props.targetId, props.workspaceId, {
            generation: props.generation,
            runId: props.runId,
          }),
        ])
        if (epoch.current !== current) return
        setRequests(next)
        setGrants(Array.isArray(nextGrants) ? nextGrants.slice(0, 500) : [])
        setError("")
      } catch (cause) {
        if (epoch.current === current) setError(errorText(cause))
      } finally {
        if (epoch.current === current) setLoading(false)
      }
    },
    [
      active,
      props.requests,
      props.targetId,
      props.workspaceId,
      props.generation,
      props.runId,
    ]
  )

  useEffect(() => {
    const current = ++epoch.current
    const epochRef = epoch
    if (active && !props.requests) {
      void load(current)
      const timer = window.setInterval(() => void load(current), 5000)
      return () => {
        epochRef.current++
        window.clearInterval(timer)
      }
    }
    return () => {
      epochRef.current++
    }
  }, [active, load, props.requests, props.switchGeneration, revision])

  const filtered = (props.requests ?? requests)
    .filter(
      (item) => !props.workspaceId || item.workspace_id === props.workspaceId
    )
    .filter((item) => statusFilter === "all" || item.status === statusFilter)
    .filter((item) =>
      [item.title, item.id, item.target_tool, item.workspace_id].some((value) =>
        value?.toLowerCase().includes(query.trim().toLowerCase())
      )
    )
    .slice(0, 500)
  const scoped = (props.requests ?? requests)
    .filter(
      (item) => !props.workspaceId || item.workspace_id === props.workspaceId
    )
    .slice(0, 500)
  const visible = filtered.slice(0, visibleLimit)
  const valid =
    confirmation?.generation === props.switchGeneration &&
    confirmation?.targetId === props.targetId
  const selectedRequest = [...scoped, ...grants].find(
    (item) => item.id === confirmation?.id
  )

  useEffect(() => {
    const focusKey = `${props.targetId ?? ""}:${props.focusId ?? ""}`
    if (!props.focusId || !active || lastFocusedRequest.current === focusKey)
      return
    const found = (props.requests ?? requests).find(
      (item) =>
        item.id === props.focusId &&
        (!props.workspaceId || item.workspace_id === props.workspaceId)
    )
    if (!found || !props.targetId) return
    lastFocusedRequest.current = focusKey
    const current = epoch.current
    void viewOperatorRequest(props.targetId, found.id, {
      generation: props.generation,
      runId: props.runId,
    })
      .then((value) => {
        if (epoch.current === current) setDetail(value)
      })
      .catch((cause) => {
        if (epoch.current === current) setError(errorText(cause))
      })
    // Follows the canonical request list, never initiates approval or denial.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.focusId,
    props.requests,
    props.workspaceId,
    props.targetId,
    props.generation,
    props.runId,
    requests,
    active,
  ])

  async function review(request: ApprovalRequest) {
    if (props.onReview) {
      props.onReview(request)
      return
    }
    if (!props.targetId || !active) return
    const current = epoch.current
    try {
      const details = await viewOperatorRequest(props.targetId, request.id, {
        generation: props.generation,
        runId: props.runId,
      })
      if (epoch.current === current) setDetail(details)
    } catch (cause) {
      if (epoch.current === current) setError(errorText(cause))
    }
  }

  async function execute() {
    const selected = confirmation
    if (!selected || !valid || pending) return
    const request = [...scoped, ...grants].find(
      (item) => item.id === selected.id
    )
    if (
      !request ||
      (selected.action !== "revoke" && request.status !== "pending")
    ) {
      setConfirmation(null)
      return
    }
    if (selected.action === "revoke" && !request.runtime_session_grant) {
      setConfirmation(null)
      return
    }
    setPending(true)
    setError("")
    const current = epoch.current
    try {
      if (selected.action === "revoke") {
        if (props.onRevoke) await props.onRevoke(request)
        else if (props.targetId && active)
          await revokeOperatorGrant(
            props.targetId,
            request.id,
            request.workspace_id,
            { generation: props.generation, runId: props.runId }
          )
        else throw new Error("Runtime is not connected")
      } else {
        if (props.onResolve) await props.onResolve(request, selected.action)
        else if (props.targetId && active)
          await resolveOperatorRequest(
            props.targetId,
            request.id,
            selected.action,
            reason,
            { generation: props.generation, runId: props.runId }
          )
        else throw new Error("Runtime is not connected")
      }
      if (epoch.current !== current) return
      setConfirmation(null)
      setReason("")
      setRevision((value) => value + 1)
      toast.success(
        selected.action === "revoke"
          ? "Grant revoked"
          : selected.action === "approve"
            ? "Request approved"
            : "Request denied"
      )
    } catch (cause) {
      if (epoch.current === current) toast.error(errorText(cause))
    } finally {
      if (epoch.current === current) setPending(false)
    }
  }

  function ask(request: ApprovalRequest, action: Decision) {
    setReason("")
    setConfirmation({
      id: request.id,
      action,
      generation: props.switchGeneration,
      targetId: props.targetId,
    })
  }

  const canModify = Boolean(active || props.onResolve || props.onRevoke)
  return (
    <>
      <div
        className={
          detail
            ? "grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,0.9fr)]"
            : "min-w-0"
        }
      >
        <section
          aria-label="Desktop approvals"
          className={
            detail
              ? "hidden min-w-0 flex-col gap-4 lg:flex"
              : "flex min-w-0 flex-col gap-4"
          }
        >
          <DesktopPageHeaderActions>
            <Badge variant="secondary" className="hidden sm:inline-flex">
              {scoped.length} requests
            </Badge>
            <Badge variant="outline" className="hidden md:inline-flex">
              {scoped.filter((item) => item.status === "pending").length}{" "}
              pending
            </Badge>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Refresh approvals"
              title="Refresh approvals"
              disabled={!active || loading}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshCw />
            </Button>
          </DesktopPageHeaderActions>
          <div className="flex flex-wrap gap-2">
            <InputGroup
              data-desktop-surface="glass"
              className="min-w-48 flex-1"
            >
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
          {props.error || error ? (
            <Alert variant="destructive">
              <AlertDescription>{props.error || error}</AlertDescription>
            </Alert>
          ) : null}
          {!active && !props.requests ? (
            <Alert>
              <AlertDescription>
                Connect a runtime to review approvals.
              </AlertDescription>
            </Alert>
          ) : null}
          {(loading || props.loading) && visible.length === 0 ? (
            <Skeleton className="h-24 w-full" />
          ) : null}
          {!loading && !props.loading && visible.length === 0 ? (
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
                    <Badge
                      variant={
                        request.status === "pending" ? "outline" : "secondary"
                      }
                    >
                      {request.status}
                    </Badge>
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
                    disabled={!props.onReview && !active}
                    onClick={() => void review(request)}
                  >
                    Review
                  </Button>
                  {request.status === "pending" && canModify ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => ask(request, "approve")}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => ask(request, "deny")}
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
          <Card size="sm">
            <CardHeader>
              <CardTitle>Runtime session grants</CardTitle>
              <CardDescription>
                Active temporary grants are governed by the Go approval owner.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {!grants.length ? (
                <p className="text-sm text-muted-foreground">
                  No runtime grants.
                </p>
              ) : (
                <ItemGroup>
                  {grants
                    .filter((item) => item.runtime_session_grant)
                    .slice(0, 100)
                    .map((grant) => (
                      <Item size="sm" variant="outline" key={grant.id}>
                        <ItemContent>
                          <ItemTitle className="break-all">
                            {grant.title || grant.id}
                          </ItemTitle>
                          <ItemDescription>
                            {grant.workspace_id} ·{" "}
                            {grant.grant_expires_at || "Runtime scoped"}
                          </ItemDescription>
                        </ItemContent>
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => ask(grant, "revoke")}
                          disabled={!active}
                        >
                          Revoke…
                        </Button>
                      </Item>
                    ))}
                </ItemGroup>
              )}
            </CardContent>
          </Card>
        </section>
        {detail ? (
          <aside
            aria-label="Approval inspect"
            data-slot="card"
            className="min-w-0 rounded-xl border bg-card p-4 shadow-sm lg:sticky lg:top-3 lg:max-h-[calc(100dvh-9rem)] lg:self-start lg:overflow-y-auto"
          >
            <div className="mb-4 flex items-start justify-between gap-3 border-b pb-3">
              <div className="min-w-0">
                <h2 className="text-base font-semibold">Approval review</h2>
                <p className="mt-1 text-xs break-all text-muted-foreground">
                  {detail.id}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDetail(null)}
                aria-label="Close approval inspect"
              >
                <ArrowLeft className="size-4 lg:hidden" />
                <X className="hidden size-4 lg:block" />
                <span className="lg:hidden">Back</span>
                <span className="hidden lg:inline">Close</span>
              </Button>
            </div>
            <ApprovalInspectContent request={detail} />
          </aside>
        ) : null}
      </div>
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm approval action</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation
                ? `Confirm ${confirmation.action} for ${confirmation.id}?`
                : ""}
              {selectedRequest ? ` ${selectedRequest.title}` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirmation?.action !== "revoke" ? (
            <Textarea
              aria-label="Decision reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Optional decision reason"
              rows={2}
            />
          ) : null}
          {!valid ? (
            <Alert variant="destructive">
              <ShieldCheck />
              <AlertDescription>
                Runtime target changed; cancel and review again.
              </AlertDescription>
            </Alert>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={!valid || pending}
              variant={
                confirmation?.action === "approve" ? "default" : "destructive"
              }
              onClick={() => void execute()}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
