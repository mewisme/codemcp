import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  Bot,
  ChevronRight,
  CircleX,
  RefreshCw,
  Search,
  Send,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"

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
import { ValueCut } from "@/components/keyframery/value-cut"
import { StateCut } from "@/components/keyframery/state-cut"
import { CopyButton } from "@/components/ui/localmode/copy-button"
import { Response } from "@/components/ui/localmode/response"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { DetailSummary } from "@/components/display/detail-row"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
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
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import type { DesktopAgentSnapshot } from "@/desktop/native"
import { DesktopPageHeaderActions } from "../../page-header-actions"
import { useStatusToast } from "../../use-status-toast"

import {
  cancelOperatorAgent,
  getOperatorAgent,
  listOperatorAgents,
  sendOperatorAgent,
  type OperatorAgent,
} from "../client"

export interface DesktopAgentsPageProps {
  agents?: readonly DesktopAgentSnapshot[]
  workspaceId?: string
  focusId?: string
  targetId?: string
  generation?: number
  runId?: string
  connected?: boolean
  loading?: boolean
  error?: string
}

const POLL_INTERVAL_MS = 5000

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function DesktopAgentsPage({
  agents: provided,
  workspaceId,
  focusId,
  targetId,
  generation,
  runId,
  connected = false,
  loading: externalLoading,
  error: externalError,
}: DesktopAgentsPageProps) {
  const [agents, setAgents] = useState<readonly OperatorAgent[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState("all")
  const [visibleLimit, setVisibleLimit] = useState(100)
  const [selected, setSelected] = useState<OperatorAgent | null>(null)
  const [details, setDetails] = useState<Record<string, unknown> | null>(null)
  const [detailsBusy, setDetailsBusy] = useState(false)
  const [detailsError, setDetailsError] = useState("")
  const [message, setMessage] = useState("")
  const [sending, setSending] = useState(false)
  const [cancelTarget, setCancelTarget] = useState<OperatorAgent | null>(null)
  const [refreshCount, setRefreshCount] = useState(0)
  const epoch = useRef(0)
  const detailRequest = useRef(0)
  const lastFocusedAgent = useRef("")

  useStatusToast({
    id: "desktop-agent-list-error",
    message: error || externalError,
  })
  useStatusToast({
    id: "desktop-agent-details-error",
    message:
      selected && detailsError ? `${selected.id}: ${detailsError}` : null,
  })

  const active = Boolean(targetId && connected)
  const refresh = useCallback(
    async (current: number) => {
      if (!targetId || !connected || provided) return
      setLoading(true)
      try {
        const rows = await listOperatorAgents(targetId, workspaceId, {
          generation,
          runId,
        })
        if (epoch.current !== current) return
        setAgents(rows)
        setError("")
      } catch (cause) {
        if (epoch.current === current) setError(errorText(cause))
      } finally {
        if (epoch.current === current) setLoading(false)
      }
    },
    [connected, provided, targetId, workspaceId, generation, runId]
  )

  useEffect(() => {
    const current = ++epoch.current
    if (active && !provided) {
      void refresh(current)
      const timer = window.setInterval(
        () => void refresh(current),
        POLL_INTERVAL_MS
      )
      return () => {
        epoch.current += 1
        window.clearInterval(timer)
      }
    }
    return () => {
      epoch.current += 1
    }
  }, [active, provided, refresh, refreshCount])

  useEffect(() => {
    if (!focusId) {
      lastFocusedAgent.current = ""
      return
    }
    if (!active) return
    const focusKey = `${targetId}:${focusId}`
    if (lastFocusedAgent.current === focusKey) return
    const agent = (provided ?? agents).find(
      (item) =>
        item.id === focusId &&
        (!workspaceId || item.workspace_id === workspaceId)
    )
    if (agent) {
      lastFocusedAgent.current = focusKey
      // Opening details is a canonical Go read, never an agent mutation.
      void showDetails(agent)
    }
    // Only react to a resolved, Go-owned row and a new deep-link destination.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    focusId,
    agents,
    provided,
    active,
    workspaceId,
    targetId,
    generation,
    runId,
  ])

  async function showDetails(agent: OperatorAgent) {
    if (!targetId || !connected) return
    const current = ++detailRequest.current
    setSelected(agent)
    setDetails(null)
    setDetailsBusy(true)
    setDetailsError("")
    setMessage("")
    try {
      const result = await getOperatorAgent(targetId, agent.id, {
        generation,
        runId,
      })
      if (detailRequest.current === current) setDetails(result)
    } catch (cause) {
      if (detailRequest.current === current) setDetailsError(errorText(cause))
    } finally {
      if (detailRequest.current === current) setDetailsBusy(false)
    }
  }

  function closeDetails() {
    detailRequest.current += 1
    setSelected(null)
    setDetails(null)
    setDetailsError("")
    setMessage("")
  }

  async function send() {
    if (
      !targetId ||
      !selected ||
      !active ||
      !details ||
      detailsBusy ||
      detailsError ||
      String(details?.state ?? selected.state) !== "idle" ||
      !message.trim() ||
      sending
    )
      return
    setSending(true)
    const current = epoch.current
    try {
      await sendOperatorAgent(targetId, selected.id, message, {
        generation,
        runId,
      })
      if (epoch.current !== current) return
      setMessage("")
      setDetails(null)
      setSelected(null)
      setRefreshCount((value) => value + 1)
      toast.success("Follow-up sent to agent")
    } catch (cause) {
      if (epoch.current === current) toast.error(errorText(cause))
    } finally {
      if (epoch.current === current) setSending(false)
    }
  }

  async function cancelAgent() {
    const agent = cancelTarget
    setCancelTarget(null)
    if (!targetId || !agent || !active) return
    const current = epoch.current
    try {
      await cancelOperatorAgent(targetId, agent.id, { generation, runId })
      if (epoch.current === current) {
        setRefreshCount((value) => value + 1)
        toast.success("Agent cancellation requested")
      }
    } catch (cause) {
      if (epoch.current === current) toast.error(errorText(cause))
    }
  }

  const sourceAgents: readonly OperatorAgent[] = provided ?? agents
  const filtered = sourceAgents
    .filter((agent) => {
      if (workspaceId && agent.workspace_id !== workspaceId) return false
      if (stateFilter !== "all" && agent.state !== stateFilter) return false
      if (!query.trim()) return true
      return [
        agent.id,
        agent.title,
        agent.backend,
        agent.model,
        agent.workspace_id,
        agent.state,
      ].some((value) =>
        value?.toLowerCase().includes(query.trim().toLowerCase())
      )
    })
    .slice(0, 500)
  const visible = filtered.slice(0, visibleLimit)
  const scoped = sourceAgents
    .filter((agent) => !workspaceId || agent.workspace_id === workspaceId)
    .slice(0, 500)
  const states = [...new Set(scoped.map((agent) => agent.state))].sort()
  const running = scoped.filter((agent) =>
    ["working", "queued", "pending", "running"].includes(agent.state)
  ).length
  const selectedState = String(details?.state ?? selected?.state ?? "")

  return (
    <>
      <div
        className={
          selected
            ? "grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,0.9fr)]"
            : "min-w-0"
        }
      >
        <section
          aria-label="Desktop agents"
          className={
            selected
              ? "hidden min-w-0 flex-col gap-4 lg:flex"
              : "flex min-w-0 flex-col gap-4"
          }
        >
          <DesktopPageHeaderActions>
            <Badge variant="secondary" className="hidden sm:inline-flex">
              <ValueCut value={scoped.length} /> total
            </Badge>
            <Badge variant="outline" className="hidden md:inline-flex">
              <ValueCut value={running} /> active
            </Badge>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Refresh agents"
              title="Refresh agents"
              disabled={!active || loading}
              onClick={() => setRefreshCount((value) => value + 1)}
            >
              <RefreshCw />
            </Button>
          </DesktopPageHeaderActions>
          <div className="flex flex-wrap items-center gap-2">
            <InputGroup
              data-desktop-surface="glass"
              className="min-w-48 flex-1"
            >
              <InputGroupAddon>
                <Search />
              </InputGroupAddon>
              <InputGroupInput
                aria-label="Filter agents"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setVisibleLimit(100)
                }}
                placeholder="Search agents, title, model, backend, workspace…"
              />
            </InputGroup>
            <NativeSelect
              data-desktop-surface="glass"
              aria-label="Filter agent state"
              className="min-w-36"
              value={stateFilter}
              onChange={(event) => {
                setStateFilter(event.target.value)
                setVisibleLimit(100)
              }}
            >
              <NativeSelectOption value="all">All states</NativeSelectOption>
              {states.map((state) => (
                <NativeSelectOption key={state} value={state}>
                  {state}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {(loading || externalLoading) && visible.length === 0 ? (
            <Skeleton className="h-28 w-full" />
          ) : null}
          {!loading && !externalLoading && visible.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Bot />
                </EmptyMedia>
                <EmptyTitle>
                  {query || stateFilter !== "all"
                    ? "No agents match these filters."
                    : "No managed agents in this workspace."}
                </EmptyTitle>
                <EmptyDescription>
                  Change the filters or connect a runtime with managed
                  executions.
                </EmptyDescription>
              </EmptyHeader>
              {query || stateFilter !== "all" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setQuery("")
                    setStateFilter("all")
                  }}
                >
                  Clear filters
                </Button>
              ) : null}
            </Empty>
          ) : null}
          <ItemGroup className="min-w-0 gap-1.5">
            {visible.map((agent) => (
              <Item
                key={agent.id}
                role="listitem"
                data-desktop-surface="glass"
                size="sm"
                variant="outline"
                className={cn(
                  "relative min-w-0 flex-nowrap overflow-hidden rounded-lg p-0 transition-colors hover:bg-muted/40",
                  selected?.id === agent.id && "desktop-selected-surface"
                )}
              >
                <button
                  type="button"
                  aria-label={`Inspect agent ${agent.id}`}
                  aria-current={selected?.id === agent.id ? "true" : undefined}
                  className="flex w-full min-w-0 items-start gap-3 p-3 pr-11 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={!active}
                  onClick={() => void showDetails(agent)}
                >
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/30">
                    <Bot className="size-4 text-muted-foreground" />
                  </div>
                  <ItemContent className="min-w-0 gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <ItemTitle className="max-w-full min-w-0">
                        {agent.title ? (
                          <span
                            className="block min-w-0 truncate"
                            title={agent.title}
                          >
                            {agent.title}
                          </span>
                        ) : null}
                        <span
                          className="block min-w-0 truncate font-mono text-xs text-muted-foreground"
                          title={agent.id}
                        >
                          {agent.id}
                        </span>
                      </ItemTitle>
                      <StateCut state={agent.state}>
                        <SemanticStatusBadge status={agent.state} />
                      </StateCut>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span className="max-w-full truncate">
                        {agent.backend || "Unknown backend"}
                      </span>
                      {agent.model ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="max-w-full truncate">
                            {agent.model}
                          </span>
                        </>
                      ) : null}
                      {agent.workspace_id ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className="max-w-full truncate font-mono"
                            title={agent.workspace_id}
                          >
                            {agent.workspace_id}
                          </span>
                        </>
                      ) : null}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span>Turn {agent.turn ?? "–"}</span>
                      <span aria-hidden="true">·</span>
                      <span>Revision {agent.revision ?? "–"}</span>
                      {agent.parent_id ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className="max-w-full truncate font-mono"
                            title={agent.parent_id}
                          >
                            Parent: {agent.parent_id}
                          </span>
                        </>
                      ) : null}
                    </div>
                    {agent.error ? (
                      <p
                        className="line-clamp-2 min-w-0 text-xs break-words text-destructive"
                        title={agent.error}
                      >
                        {agent.error}
                      </p>
                    ) : null}
                  </ItemContent>
                  <ChevronRight
                    aria-hidden="true"
                    className="absolute top-4 right-3 size-4 text-muted-foreground"
                  />
                </button>
                {["working", "queued", "pending", "running"].includes(
                  agent.state
                ) ? (
                  <ItemActions className="absolute right-2 bottom-2">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Cancel agent ${agent.id}`}
                      title="Cancel agent"
                      className="text-muted-foreground hover:text-destructive"
                      disabled={!active}
                      onClick={() => setCancelTarget(agent)}
                    >
                      <CircleX />
                    </Button>
                  </ItemActions>
                ) : null}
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
              Show more agents ({filtered.length - visibleLimit} remaining)
            </Button>
          ) : null}
        </section>
        {selected ? (
          <Card
            key={selected.id}
            size="sm"
            role="complementary"
            aria-label="Agent inspect"
            data-agent-inspect
            className="flex h-[max(16rem,calc(100dvh-22rem))] max-h-[72rem] min-w-0 flex-col gap-0 overflow-hidden py-0 lg:sticky lg:top-3 lg:self-start"
          >
            <CardHeader className="shrink-0 border-b py-4">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Back to agents"
                  title="Back to agents"
                  className="lg:hidden"
                  onClick={closeDetails}
                >
                  <ArrowLeft />
                </Button>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <CardTitle>Agent inspect</CardTitle>
                  <CardDescription className="font-mono text-xs break-all">
                    {selected.id}
                  </CardDescription>
                </div>
                <StateCut state={selectedState}>
                  <SemanticStatusBadge status={selectedState} />
                </StateCut>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close agent inspect"
                  title="Close agent inspect"
                  onClick={closeDetails}
                >
                  <X />
                </Button>
              </div>
            </CardHeader>
            <Tabs
              defaultValue="overview"
              className="flex min-h-0 flex-1 flex-col gap-0"
            >
              <DetailTabsList
                aria-label="Agent inspector views"
                className="mx-4 shrink-0"
              >
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="result">Result</TabsTrigger>
                <TabsTrigger value="raw">Raw JSON</TabsTrigger>
              </DetailTabsList>
              <ScrollArea className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
                <TabsContent
                  value="overview"
                  className="m-0 flex min-w-0 flex-col gap-4 p-4"
                >
                  {detailsBusy ? (
                    <Skeleton
                      aria-label="Loading agent detail"
                      className="h-24 w-full"
                    />
                  ) : null}
                  <DetailSummary
                    items={[
                      {
                        label: "Agent ID",
                        value: (
                          <span className="inline-flex min-w-0 items-center gap-2 break-all">
                            {selected.id}
                            <CopyButton value={selected.id} />
                          </span>
                        ),
                        mono: true,
                      },
                      {
                        label: "Backend",
                        value: String(
                          details?.backend ?? selected.backend ?? "-"
                        ),
                      },
                      {
                        label: "Workspace",
                        value: String(
                          details?.workspace_id ?? selected.workspace_id ?? "-"
                        ),
                        mono: true,
                      },
                      {
                        label: "Model",
                        value: String(details?.model ?? selected.model ?? "-"),
                      },
                      {
                        label: "Parent",
                        value: String(
                          details?.parent_id ?? selected.parent_id ?? "-"
                        ),
                        mono: true,
                      },
                      {
                        label: "Depth",
                        value: String(details?.depth ?? selected.depth ?? "-"),
                      },
                      {
                        label: "Turn",
                        value: String(details?.turn ?? selected.turn ?? "-"),
                      },
                      {
                        label: "Revision",
                        value: String(
                          details?.revision ?? selected.revision ?? "-"
                        ),
                      },
                      {
                        label: "Created",
                        value: String(
                          details?.created_at ?? selected.created_at ?? "-"
                        ),
                      },
                      {
                        label: "Updated",
                        value: String(
                          details?.updated_at ?? selected.updated_at ?? "-"
                        ),
                      },
                    ]}
                  />
                  {details?.error || selected.error ? (
                    <div className="flex min-w-0 flex-col gap-2">
                      <h3 className="text-sm font-medium text-destructive">
                        Error
                      </h3>
                      <p className="text-sm break-words whitespace-pre-wrap text-destructive">
                        {String(details?.error ?? selected.error)}
                      </p>
                    </div>
                  ) : null}
                </TabsContent>
                <TabsContent
                  value="result"
                  className="m-0 flex min-w-0 flex-col gap-3 p-4"
                >
                  {detailsBusy ? <Skeleton className="h-24 w-full" /> : null}
                  {details?.result != null ? (
                    <div
                      aria-label="Agent result"
                      className="min-w-0 text-sm break-words"
                    >
                      <Response>{String(details.result)}</Response>
                    </div>
                  ) : !detailsBusy ? (
                    <p className="text-sm text-muted-foreground">
                      No agent result available.
                    </p>
                  ) : null}
                </TabsContent>
                <TabsContent value="raw" className="m-0 min-w-0 p-4">
                  {detailsBusy ? (
                    <Skeleton
                      aria-label="Loading agent JSON"
                      className="h-24 w-full"
                    />
                  ) : (
                    <JsonViewer value={details ?? selected} />
                  )}
                </TabsContent>
              </ScrollArea>
            </Tabs>
            {details &&
            !detailsBusy &&
            !detailsError &&
            selectedState === "idle" ? (
              <CardContent className="flex shrink-0 flex-col gap-2 border-t p-4">
                <Textarea
                  aria-label="Agent follow-up message"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  rows={2}
                  placeholder="Send another turn to an idle agent"
                  disabled={!active || sending}
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    Idle · Ready for follow-up
                  </span>
                  <Button
                    size="sm"
                    disabled={!active || !message.trim() || sending}
                    onClick={() => void send()}
                  >
                    <Send data-icon="inline-start" /> Send
                  </Button>
                </div>
              </CardContent>
            ) : null}
          </Card>
        ) : null}
      </div>
      <AlertDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel managed agent?</AlertDialogTitle>
            <AlertDialogDescription>
              Cancel {cancelTarget?.id}? CodeMCP Go owns the cancellation
              decision and effects.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep running</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => void cancelAgent()}
            >
              Cancel agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
