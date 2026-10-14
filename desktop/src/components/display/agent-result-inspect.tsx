import { cn } from "cn"
import { RefreshCw } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Response } from "@/components/ui/localmode/response"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"

/** Shared, read-only presentation; the caller owns the canonical Go detail read. */
export function AgentResultInspect({
  details,
  loading,
  error,
  onRetry,
  className,
  scrollable = true,
}: {
  details: Record<string, unknown> | null
  loading: boolean
  error: string
  onRetry?: () => void
  className?: string
  scrollable?: boolean
}) {
  const result = typeof details?.result === "string" ? details.result : ""
  const markdown = details?.result_format === "markdown"
  const failure = typeof details?.error === "string" ? details.error : ""
  const content = (
    <>
      {loading ? (
        <Skeleton aria-label="Loading agent result" className="h-24 w-full" />
      ) : null}
      {!loading && error ? (
        <div role="alert" className="flex min-w-0 flex-col gap-2">
          <p className="break-words text-destructive">{error}</p>
          {onRetry ? (
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              onClick={onRetry}
            >
              <RefreshCw data-icon="inline-start" /> Retry result
            </Button>
          ) : null}
        </div>
      ) : null}
      {!loading && !error && details ? (
        <>
          {result ? (
            <div
              aria-label="Agent result"
              className="max-w-full min-w-0 break-words"
            >
              {markdown ? (
                <Response>{result}</Response>
              ) : (
                <p className="wrap-anywhere whitespace-pre-wrap">{result}</p>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground">No agent result available.</p>
          )}
          {failure ? (
            <p className="break-words text-destructive">{failure}</p>
          ) : null}
          {onRetry ? (
            <Button
              size="sm"
              variant="ghost"
              className="self-start"
              onClick={onRetry}
            >
              <RefreshCw data-icon="inline-start" /> Refresh result
            </Button>
          ) : null}
        </>
      ) : null}
    </>
  )
  return (
    <section
      aria-label="Agent result inspect"
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}
    >
      {scrollable ? (
        <ScrollArea className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
          <div className="flex min-w-0 flex-col gap-3 p-3 text-sm">
            {content}
          </div>
        </ScrollArea>
      ) : (
        <div className="flex min-w-0 flex-col gap-3 text-sm">{content}</div>
      )}
    </section>
  )
}
