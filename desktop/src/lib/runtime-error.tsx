import { toast } from "sonner"

import { Button } from "@/components/ui/button"

export type RuntimeErrorDetails = {
  message: string
  operation?: string
  code?: string
  retryable?: boolean
}

// Produced by operation_error_message in
// desktop/src-tauri/src/native/runtime/manager/gateway.rs.
const remoteError =
  /^Operation (\S+): ([\s\S]*?) \[code=([a-z_]+), retryable=(true|false)\]$/

/** Splits a Desktop runtime error string into message and structured details. */
export function parseRuntimeError(text: string): RuntimeErrorDetails {
  const match = remoteError.exec(text.trim())
  if (!match) return { message: text }
  return {
    message: match[2],
    operation: match[1],
    code: match[3],
    retryable: match[4] === "true",
  }
}

export function runtimeErrorDetailLines(error: RuntimeErrorDetails) {
  return [
    error.operation ? `Operation: ${error.operation}` : "",
    error.code ? `Code: ${error.code}` : "",
    error.retryable === undefined ? "" : `Retryable: ${error.retryable}`,
  ].filter(Boolean)
}

function RuntimeErrorBody({ error }: { error: RuntimeErrorDetails }) {
  const lines = runtimeErrorDetailLines(error)
  if (lines.length === 0) return <>{error.message}</>
  const report = [error.message, ...lines].join("\n")
  return (
    <div className="flex flex-col gap-1">
      <span>{error.message}</span>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">
          Details
        </summary>
        <div className="mt-1 flex flex-col gap-1">
          {lines.map((line) => (
            <span key={line} className="font-mono">
              {line}
            </span>
          ))}
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="w-fit"
            onClick={() => void navigator.clipboard?.writeText(report)}
          >
            Copy details
          </Button>
        </div>
      </details>
    </div>
  )
}

/**
 * Shows a runtime failure as a dismissible error toast: the human message,
 * with operation/code/retryable behind an expandable, copyable Details block.
 */
export function toastRuntimeError(
  text: string,
  options: { title?: string; id?: string } = {}
) {
  const error = parseRuntimeError(text)
  const body = <RuntimeErrorBody error={error} />
  return toast.error(options.title ?? body, {
    ...(options.id ? { id: options.id } : {}),
    ...(options.title ? { description: body } : {}),
    closeButton: true,
  })
}
