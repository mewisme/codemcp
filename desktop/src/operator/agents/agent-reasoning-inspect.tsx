import { ArrowUpRight, RefreshCw, Wrench } from "lucide-react"
import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Response } from "@/components/ui/localmode/response"
import { formatUserTime } from "@/lib/user-time"

import {
  type OperatorReasoningEntry,
  readOperatorAgentReasoning,
} from "../client"

// Content only comes from the explicit, bound, operator-authorized read.
// Never feed reasoning text into the broad agent snapshot or status stream.
export function AgentReasoningInspect({
  agentId,
  targetId,
  generation,
  runId,
  active,
}: {
  agentId: string
  targetId?: string
  generation?: number
  runId?: string
  active: boolean
}) {
  const [entries, setEntries] = useState<OperatorReasoningEntry[]>([])
  const [gap, setGap] = useState(false)
  const [error, setError] = useState("")
  const [terminal, setTerminal] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (!targetId || !runId || !active || !Number.isSafeInteger(generation))
      return
    let cancelled = false
    const run = async () => {
      let cursor = 0
      while (!cancelled) {
        try {
          const page = await readOperatorAgentReasoning(
            targetId,
            agentId,
            cursor,
            { generation, runId },
            1500
          )
          if (cancelled) return
          if (!page.history_complete) setGap(true)
          if (page.entries.length > 0) {
            setEntries((previous) => {
              const bySequence = new Map(
                previous.map((item) => [item.sequence, item])
              )
              for (const item of page.entries)
                bySequence.set(item.sequence, item)
              return Array.from(bySequence.values())
                .sort((a, b) => a.sequence - b.sequence)
                .slice(-64)
            })
          }
          cursor = Math.max(cursor, page.latest_sequence)
          setTerminal(page.terminal)
          if (page.terminal) return
        } catch (cause) {
          if (!cancelled) {
            setError(cause instanceof Error ? cause.message : String(cause))
          }
          return
        }
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [targetId, agentId, generation, runId, active, retry])

  return (
    <section
      aria-label="Agent reasoning responses"
      className="flex min-w-0 flex-col gap-4 p-4 text-sm"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Agent responses, visible thinking, and tool calls in execution order.
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={
            !active || !targetId || !runId || !Number.isSafeInteger(generation)
          }
          onClick={() => {
            setError("")
            setRetry((value) => value + 1)
          }}
        >
          <RefreshCw data-icon="inline-start" /> Refresh
        </Button>
      </div>
      {gap ? (
        <p role="status" className="text-xs text-muted-foreground">
          Older reasoning responses are no longer retained by the runtime.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      ) : null}
      {!active ? (
        <p className="text-muted-foreground">Runtime disconnected.</p>
      ) : null}
      {entries.length === 0 && !error && active ? (
        <p className="text-muted-foreground">
          {terminal
            ? "No reasoning responses or tool calls were captured."
            : "Waiting for agent activity…"}
        </p>
      ) : null}
      {entries.map((entry) => (
        <article
          key={entry.sequence}
          className="flex min-w-0 flex-col gap-2 border-b pb-3 last:border-b-0"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {entry.source === "tool_call"
                ? "Tool call"
                : entry.source === "chatgpt-web"
                  ? "ChatGPT Web thinking"
                  : "Agent response"}
            </span>
            {entry.source !== "tool_call" ? (
              <span>
                Turn {entry.turn} · Attempt {entry.attempt_generation} · #
                {entry.sequence}
              </span>
            ) : null}
            <span>
              {formatUserTime(entry.time, { variant: "full", fallback: "" })}
            </span>
          </div>
          {entry.source === "tool_call" &&
          entry.tool &&
          entry.call_id &&
          runId ? (
            <a
              href={activityToolCallHref(
                entry.call_id,
                entry.tool,
                entry.workspace_id
              )}
              aria-label={`View ${entry.tool} call in Activity logs`}
              title="Open tool call in Activity logs"
              className="group flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2 text-xs transition-colors hover:border-border hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Wrench
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1 truncate font-mono font-medium text-foreground">
                {entry.tool}
              </span>
              <ArrowUpRight
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground"
              />
            </a>
          ) : entry.source !== "tool_call" ? (
            <div className="min-w-0 break-words">
              {entry.source === "agent_reasoning" ? (
                <Response>{entry.content}</Response>
              ) : (
                <p className="wrap-anywhere whitespace-pre-wrap">
                  {entry.content}
                </p>
              )}
            </div>
          ) : null}
        </article>
      ))}
    </section>
  )
}

/** The shell owns one HashRouter; Activity resolves this canonical call key. */
function activityToolCallHref(
  callId: string,
  tool: string,
  workspaceId?: string
) {
  const search = new URLSearchParams({ tab: "tools" })
  search.set("tool", tool)
  if (workspaceId) search.set("workspace_id", workspaceId)
  return `#/activity/events/${encodeURIComponent(`call:runtime.tool_calls:${callId}`)}?${search.toString()}`
}
