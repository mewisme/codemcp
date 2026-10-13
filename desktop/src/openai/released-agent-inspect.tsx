import { useCallback, useEffect, useRef, useState } from "react"

import { AgentResultInspect } from "@/components/display/agent-result-inspect"
import type { DesktopAgentSnapshot } from "@/native/operator"
import { getOperatorAgent } from "@/operator/client"

type ResultState = {
  key: string
  busy: boolean
  details: Record<string, unknown> | null
  error: string
}

function describeError(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Selected released tabs fetch Go results on demand; no native tab is recreated. */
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
  const bindingKey = `${targetId}/${generation}/${runId}/${agent.id}/${agent.revision}/${agent.attempt_generation ?? ""}`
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
    void getOperatorAgent(targetId, agent.id, { generation, runId })
      .then((details) => {
        if (
          details.id !== agent.id ||
          details.workspace_id !== agent.workspace_id ||
          details.backend !== agent.backend ||
          typeof details.revision !== "number" ||
          details.revision < agent.revision ||
          (agent.attempt_generation != null &&
            details.attempt_generation !== agent.attempt_generation)
        ) {
          throw new Error(
            "Agent result no longer matches the selected execution."
          )
        }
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
    agent.id,
    agent.workspace_id,
    agent.backend,
    agent.revision,
    agent.attempt_generation,
    targetId,
    generation,
    runId,
    connected,
    bindingKey,
  ])
  useEffect(() => {
    // The fetch runs only while this result tab is selected. Runtime changes,
    // tab dismissal and new attempts invalidate any outstanding response.
    let disposed = false
    queueMicrotask(() => {
      if (!disposed) refresh()
    })
    return () => {
      disposed = true
      epoch.current += 1
    }
  }, [refresh])

  const current = result.key === bindingKey
  return (
    <div
      aria-label={`Managed agent ${agent.id} inspect`}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-border"
    >
      <div className="shrink-0 border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
        Agent result · native WebView released
      </div>
      <AgentResultInspect
        details={current ? result.details : null}
        loading={!current || result.busy}
        error={current ? result.error : ""}
        onRetry={refresh}
      />
    </div>
  )
}
