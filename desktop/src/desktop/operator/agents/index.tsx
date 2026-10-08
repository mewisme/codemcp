import { useCallback, useEffect, useRef, useState } from "react"
import { Bot, CircleX, RefreshCw, Send } from "lucide-react"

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
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import type { DesktopAgentSnapshot } from "@/desktop/native"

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
    } catch (cause) {
      if (epoch.current === current) setError(errorText(cause))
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
      if (epoch.current === current) setRefreshCount((value) => value + 1)
    } catch (cause) {
      if (epoch.current === current) setError(errorText(cause))
    }
  }

  const filtered = (provided ?? agents)
    .filter((agent) => {
      if (workspaceId && agent.workspace_id !== workspaceId) return false
      if (!query.trim()) return true
      return [agent.id, agent.backend, agent.workspace_id, agent.state].some(
        (value) => value?.toLowerCase().includes(query.trim().toLowerCase())
      )
    })
    .slice(0, 500)
  const visible = filtered.slice(0, visibleLimit)

  return (
    <section aria-label="Desktop agents" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-xl font-semibold">Agents</h2>
          <p className="text-sm text-muted-foreground">
            Canonical managed-agent records. Sending and cancellation are
            executed by Go.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!active || loading}
          onClick={() => setRefreshCount((value) => value + 1)}
        >
          <RefreshCw data-icon="inline-start" /> Refresh
        </Button>
      </div>
      <Input
        aria-label="Filter agents"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Filter by agent ID, backend, workspace, state"
      />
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
        <p className="text-sm text-muted-foreground">No agents.</p>
      ) : null}
      <ItemGroup className="gap-2">
        {visible.map((agent) => (
          <Item key={agent.id} size="sm" variant="outline">
            <ItemContent className="min-w-0">
              <ItemTitle className="flex flex-wrap items-center gap-2">
                <Bot />{" "}
                <span className="truncate font-mono text-xs">{agent.id}</span>
                <Badge variant="secondary">{agent.state}</Badge>
              </ItemTitle>
              <ItemDescription className="break-all">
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
            <ItemActions>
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
                variant="destructive"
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
              <div className="font-mono text-xs break-all">{selected.id}</div>
              <Badge variant="outline">{selected.state}</Badge>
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
                    <p className="max-h-48 overflow-auto break-words whitespace-pre-wrap text-muted-foreground">
                      {String(details.result)}
                    </p>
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
