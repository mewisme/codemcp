import { useCallback, useEffect, useRef, useState } from "react"

import { AgentResultInspect } from "@/components/display/agent-result-inspect"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { DesktopAgentSnapshot } from "@/native/operator"
import { AgentReasoningInspect } from "@/operator/agents/agent-reasoning-inspect"
import { assertMatchingAgentDetail, getOperatorAgent } from "@/operator/client"

type ResultState = {
  key: string
  busy: boolean
  details: Record<string, unknown> | null
  error: string
}

function describeError(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * Released native WebViews are never recreated for inspection. Fetch the
 * selected agent's result or private reasoning history using bound Go reads.
 */
export function ReleasedAgentInspect({
  agent,
  targetId,
  generation,
  runId,
  connected,
}: {
  agent: DesktopAgentSnapshot
  targetId: string
  generation?: number
  runId: string
  connected: boolean
}) {
  const epoch = useRef(0)
  const [view, setView] = useState<"result" | "reasoning">("result")
  const {
    id: agentId,
    workspace_id: workspaceId,
    backend,
    revision,
    attempt_generation: attemptGeneration,
  } = agent
  const bindingKey = `${targetId}/${generation}/${runId}/${agentId}/${revision}/${attemptGeneration ?? ""}`
  const [result, setResult] = useState<ResultState>({
    key: "",
    busy: false,
    details: null,
    error: "",
  })
  const refresh = useCallback(() => {
    const request = ++epoch.current
    if (!connected || !targetId || !runId || generation == null) return
    setResult({ key: bindingKey, busy: true, details: null, error: "" })
    void getOperatorAgent(targetId, agentId, { generation, runId })
      .then((details) => {
        assertMatchingAgentDetail(details, {
          id: agentId,
          workspace_id: workspaceId,
          backend,
          revision,
          attempt_generation: attemptGeneration,
        })
        if (epoch.current === request) {
          setResult({ key: bindingKey, busy: false, details, error: "" })
        }
      })
      .catch((cause) => {
        if (epoch.current === request) {
          setResult({
            key: bindingKey,
            busy: false,
            details: null,
            error: describeError(cause),
          })
        }
      })
  }, [
    agentId,
    workspaceId,
    backend,
    revision,
    attemptGeneration,
    targetId,
    generation,
    runId,
    connected,
    bindingKey,
  ])
  useEffect(() => {
    // Do not fetch the result behind Reasoning. Switching tabs or executions
    // invalidates any outstanding result response.
    if (view !== "result") return
    let disposed = false
    queueMicrotask(() => {
      if (!disposed) refresh()
    })
    return () => {
      disposed = true
      epoch.current += 1
    }
  }, [refresh, view])

  const current = result.key === bindingKey
  return (
    <div
      aria-label={`Managed agent ${agent.id} inspect`}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-border"
    >
      <div className="shrink-0 border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
        Agent history · native WebView released
      </div>
      <Tabs
        value={view}
        onValueChange={(next) => {
          if (next === "result" || next === "reasoning") setView(next)
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0"
      >
        <TabsList
          aria-label="Released agent views"
          variant="line"
          className="mx-3 mb-1 min-w-0 shrink-0 justify-start"
        >
          <TabsTrigger value="result" onClick={() => setView("result")}>
            Result
          </TabsTrigger>
          <TabsTrigger value="reasoning" onClick={() => setView("reasoning")}>
            Reasoning
          </TabsTrigger>
        </TabsList>
        <TabsContent
          value="result"
          className="m-0 flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <AgentResultInspect
            details={current ? result.details : null}
            loading={!current || result.busy}
            error={current ? result.error : ""}
            onRetry={
              current &&
              result.error.startsWith(
                "Agent result is no longer available in this runtime."
              )
                ? undefined
                : refresh
            }
          />
        </TabsContent>
        <TabsContent
          value="reasoning"
          className="m-0 flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {view === "reasoning" ? (
            <ScrollArea className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
              <AgentReasoningInspect
                key={`${targetId}/${generation}/${runId}/${workspaceId}/${agentId}/${attemptGeneration ?? ""}`}
                agentId={agentId}
                targetId={targetId}
                generation={generation}
                runId={runId}
                active={connected}
              />
            </ScrollArea>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  )
}
