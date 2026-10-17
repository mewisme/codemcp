import { useCallback, useEffect, useRef, useState } from "react"

import { JsonViewer } from "@/components/display/json-viewer"
import { Button } from "@/components/ui/button"

import {
  type ApprovalExplainStatus,
  type ApprovalExplanationResult,
  getApprovalExplainStatus,
  type OperatorBinding,
  triggerApprovalExplanation,
  viewApprovalExplanation,
} from "../client"

export function ApprovalExplanation({
  id,
  targetId,
  binding,
  active,
}: {
  id: string
  targetId?: string
  binding: OperatorBinding
  active: boolean
}) {
  const [status, setStatus] = useState<ApprovalExplainStatus | null>(null)
  const [result, setResult] = useState<ApprovalExplanationResult | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  const request = useRef(false)

  const load = useCallback(
    async (revision: number) => {
      if (!active || !targetId || request.current) return
      request.current = true
      try {
        const [nextStatus, nextResult] = await Promise.all([
          getApprovalExplainStatus(targetId, {
            generation: binding.generation,
            runId: binding.runId,
          }),
          viewApprovalExplanation(targetId, id, {
            generation: binding.generation,
            runId: binding.runId,
          }),
        ])
        if (epoch.current !== revision) return
        if (nextResult.request_id !== id)
          throw new Error("Approval explanation belongs to another request")
        setStatus(nextStatus)
        setResult(nextResult)
        setError("")
      } catch (cause) {
        if (epoch.current === revision)
          setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (epoch.current === revision) {
          setBusy(false)
          request.current = false
        }
      }
    },
    [active, targetId, id, binding.generation, binding.runId]
  )

  useEffect(() => {
    const generationRef = epoch
    const revision = ++generationRef.current
    queueMicrotask(() => {
      setResult(null)
      setStatus(null)
      setError("")
      if (active && targetId) {
        setBusy(true)
        void load(revision)
      }
    })
    return () => {
      ++generationRef.current
      request.current = false
    }
  }, [load, active, targetId])

  useEffect(() => {
    if (!active || !targetId || result?.state !== "pending") return
    const timer = setInterval(() => void load(epoch.current), 4000)
    return () => clearInterval(timer)
  }, [active, targetId, result?.state, id, load])

  const trigger = async () => {
    if (
      !active ||
      !targetId ||
      !status?.available ||
      busy ||
      request.current ||
      (result?.state !== "none" && result?.state !== "failed")
    )
      return
    const revision = epoch.current
    setBusy(true)
    try {
      const next = await triggerApprovalExplanation(
        targetId,
        id,
        result?.state === "failed",
        binding
      )
      if (epoch.current !== revision) return
      if (next.request_id !== id)
        throw new Error("Go explanation identity changed")
      setResult(next)
      setError("")
    } catch (cause) {
      if (epoch.current === revision)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (epoch.current === revision) setBusy(false)
    }
  }

  return (
    <section
      aria-label="Approval explanation"
      className="flex min-w-0 flex-col gap-3 text-sm"
    >
      <p className="text-xs text-muted-foreground">
        Advisory Go explanation only; it does not approve requests or grant
        access.
      </p>
      {status && (
        <p className="text-xs text-muted-foreground">
          Provider: {status.active_provider || "none"} · {status.mode} ·{" "}
          {status.readiness}
          {status.reason ? ` · ${status.reason}` : ""}
        </p>
      )}
      {!active && (
        <p role="status" className="text-xs text-muted-foreground">
          Go runtime is unavailable.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs break-words text-destructive">
          {error}
        </p>
      )}
      {result && (
        <p role="status" className="text-xs text-muted-foreground">
          Explanation: {result.state} · Attempt {result.attempt ?? 0}
          {result.failure && ` · ${result.failure}`}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!active || busy}
          onClick={() => {
            setBusy(true)
            void load(epoch.current)
          }}
        >
          {busy ? "Reading…" : "Refresh explanation"}
        </Button>
        {status?.available &&
          (result?.state === "none" || result?.state === "failed") && (
            <Button
              size="sm"
              disabled={!active || busy}
              onClick={() => void trigger()}
            >
              {result.state === "failed"
                ? "Retry Go explanation"
                : "Generate explanation"}
            </Button>
          )}
      </div>
      {result?.explanation && <JsonViewer value={result.explanation} />}
    </section>
  )
}
