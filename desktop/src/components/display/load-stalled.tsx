import { CircleAlert, RefreshCw } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { useReportDataHealth } from "@/runtime/data-health-context"

export const LOAD_STALL_MS = 8000

export function LoadStalled({
  onRetry,
  title = "Still loading",
  description = "The runtime is connected but this data has not arrived yet.",
}: {
  onRetry: () => void
  title?: string
  description?: string
}) {
  return (
    <Alert role="alert" data-load-stalled>
      <CircleAlert />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{description}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={onRetry}
        >
          <RefreshCw data-icon="inline-start" />
          Retry
        </Button>
      </AlertDescription>
    </Alert>
  )
}

/**
 * Renders a loading placeholder and swaps it for an inline retry state once it
 * has been mounted longer than `timeoutMs`. Mount it only while loading.
 */
export function StallGuard({
  onRetry,
  children,
  timeoutMs = LOAD_STALL_MS,
  ...copy
}: {
  onRetry: () => void
  children: ReactNode
  timeoutMs?: number
  title?: string
  description?: string
}) {
  const [stalled, setStalled] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const timer = window.setTimeout(() => setStalled(true), timeoutMs)
    return () => window.clearTimeout(timer)
  }, [timeoutMs, attempt])
  useReportDataHealth(stalled ? "delayed" : null)
  return stalled ? (
    <LoadStalled
      onRetry={() => {
        setStalled(false)
        setAttempt((value) => value + 1)
        onRetry()
      }}
      {...copy}
    />
  ) : (
    children
  )
}
