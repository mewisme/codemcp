import { useCallback, useEffect, useRef, useState } from "react"
import { Bot, CircleX, RefreshCw, Search, Send } from "lucide-react"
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
import { ValueCut } from "@/components/keyframery/value-cut"
import { StateCut } from "@/components/keyframery/state-cut"
import { CopyButton } from "@/components/ui/localmode/copy-button"
import { Response } from "@/components/ui/localmode/response"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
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
import { Textarea } from "@/components/ui/textarea"
import type { DesktopAgentSnapshot } from "@/desktop/native"
import { DesktopPageHeaderActions } from "../../page-header-actions"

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
  const [message, setMessage] = useState("")
  const [sending, setSending] = useState(false)
  const [cancelTarget, setCancelTarget] = useState<OperatorAgent | null>(null)
  const [refreshCount, setRefreshCount] = useState(0)
  const epoch = useRef(0)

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
    if (!active || !focusId || selected?.id === focusId) return
    const agent = (provided ?? agents).find(
      (item) =>
        item.id === focusId &&
        (!workspaceId || item.workspace_id === workspaceId)
    )
    if (agent) {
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
    setSelected(agent)
    setDetails(null)
    setDetailsBusy(true)
    setMessage("")
    const current = epoch.current
    try {
      const result = await getOperatorAgent(targetId, agent.id, {
        generation,
        runId,
      })
      if (epoch.current === current) setDetails(result)
    } catch (cause) {
      if (epoch.current === current) setError(errorText(cause))
    } finally {
      if (epoch.current === current) setDetailsBusy(false)
    }
  }

  async function send() {
    if (!targetId || !selected || !active || !message.trim() || sending) return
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

  const filtered = (provided ?? agents)
    .filter((agent) => {
      if (workspaceId && agent.workspace_id !== workspaceId) return false
      if (stateFilter !== "all" && agent.state !== stateFilter) return false
      if (!query.trim()) return true
      return [agent.id, agent.backend, agent.workspace_id, agent.state].some(
        (value) => value?.toLowerCase().includes(query.trim().toLowerCase())
      )
    })
    .slice(0, 500)
  const visible = filtered.slice(0, visibleLimit)
  const scoped = (provided ?? agents)
    .filter((agent) => !workspaceId || agent.workspace_id === workspaceId)
    .slice(0, 500)
  const states = [...new Set(scoped.map((agent) => agent.state))].sort()
  const running = scoped.filter((agent) =>
    ["working", "queued", "pending", "running"].includes(agent.state)
  ).length

  return (
    <section aria-label="Desktop agents" className="flex flex-col gap-4">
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
        <InputGroup className="min-w-48 flex-1">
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
            placeholder="Search agents, backend, workspace…"
          />
        </InputGroup>
        <NativeSelect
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
      {!active && !provided ? (
        <Alert>
          <AlertDescription>
            Connect a runtime to inspect managed agents.
          </AlertDescription>
        </Alert>
      ) : null}
      {error || externalError ? (
        <Alert variant="destructive">
          <AlertDescription>{error || externalError}</AlertDescription>
        </Alert>
      ) : null}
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
              Change the filters or connect a runtime with managed executions.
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
      <ItemGroup className="gap-1">
        {visible.map((agent) => (
          <Item
            key={agent.id}
            size="sm"
            variant="outline"
            className="min-w-0 gap-2 py-2"
          >
            <ItemContent className="min-w-0">
              <ItemTitle className="flex flex-wrap items-center gap-2">
                <Bot className="size-4 shrink-0 text-muted-foreground" />{" "}
                <span className="truncate font-mono text-xs">{agent.id}</span>
                <Badge variant="secondary">{agent.state}</Badge>
              </ItemTitle>
              <ItemDescription className="text-xs break-all">
                {agent.workspace_id} · {agent.backend} · Turn {agent.turn} ·
                Revision {agent.revision}
                {agent.parent_id ? ` · Parent: ${agent.parent_id}` : ""}
              </ItemDescription>
              {(agent as OperatorAgent).error ? (
                <p className="text-sm text-destructive">
                  {(agent as OperatorAgent).error}
                </p>
              ) : null}
            </ItemContent>
            <ItemActions className="shrink-0 flex-wrap justify-end">
              <Button
                size="sm"
                variant="outline"
                disabled={!active}
                onClick={() => void showDetails(agent)}
              >
                Details
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={
                  !active ||
                  !["working", "queued", "pending", "running"].includes(
                    agent.state
                  )
                }
                onClick={() => setCancelTarget(agent)}
              >
                <CircleX data-icon="inline-start" /> Cancel
              </Button>
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
      {filtered.length > visibleLimit ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => setVisibleLimit((value) => Math.min(value + 100, 500))}
        >
          Show more agents ({filtered.length - visibleLimit} remaining)
        </Button>
      ) : null}
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Agent details</DialogTitle>
            <DialogDescription>
              Read-only canonical agent state and explicit follow-up message.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="font-mono text-xs break-all">
                  {selected.id}
                </span>
                <CopyButton value={selected.id} />
              </div>
              <StateCut state={selected.state} className="self-start">
                <Badge variant="outline">{selected.state}</Badge>
              </StateCut>
              {detailsBusy ? <Skeleton className="h-20 w-full" /> : null}
              {details ? (
                <div className="flex flex-col gap-2">
                  <div>
                    Backend: {String(details.backend ?? selected.backend)}
                  </div>
                  <div>
                    Workspace:{" "}
                    {String(details.workspace_id ?? selected.workspace_id)}
                  </div>
                  <div>
                    Revision: {String(details.revision ?? selected.revision)}
                  </div>
                  {details.error ? (
                    <p className="text-destructive">{String(details.error)}</p>
                  ) : null}
                  {details.result ? (
                    <div
                      aria-label="Agent result"
                      className="max-h-48 overflow-auto rounded-md border bg-muted/20 p-3 text-sm"
                    >
                      <Response>{String(details.result)}</Response>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <Textarea
                aria-label="Agent follow-up message"
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                rows={3}
                placeholder="Send another turn to an idle agent"
              />
              <Button
                disabled={
                  !active ||
                  !message.trim() ||
                  selected.state !== "idle" ||
                  sending
                }
                onClick={() => void send()}
              >
                <Send data-icon="inline-start" /> Send
              </Button>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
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
    </section>
  )
}
