import type { CSSProperties } from "react"
import JsonView from "@uiw/react-json-view"

const theme = {
  "--w-rjv-background-color": "transparent",
  "--w-rjv-color": "var(--foreground)",
  "--w-rjv-font-family": "var(--font-mono)",
  "--w-rjv-line-color": "var(--border)",
  "--w-rjv-arrow-color": "var(--muted-foreground)",
  "--w-rjv-key-string": "var(--foreground)",
  "--w-rjv-key-number": "var(--foreground)",
  "--w-rjv-info-color": "var(--muted-foreground)",
  "--w-rjv-type-string-color": "var(--foreground)",
  "--w-rjv-type-int-color": "var(--primary)",
  "--w-rjv-type-float-color": "var(--primary)",
  "--w-rjv-type-boolean-color": "var(--primary)",
  "--w-rjv-type-null-color": "var(--muted-foreground)",
} as CSSProperties

/** Read-only tree, mounted only when the inspector JSON tab is visible. */
export default function ActivityJsonTree({
  value,
}: {
  value: Record<string, unknown>
}) {
  return (
    <div
      data-activity-json-tree
      className="min-w-0 overflow-x-auto rounded-lg border bg-muted/20 p-3 font-mono text-xs"
    >
      <JsonView
        value={value}
        keyName="record"
        collapsed={2}
        displayDataTypes={false}
        highlightUpdates={false}
        shortenTextAfterLength={120}
        enableClipboard
        style={theme}
      />
    </div>
  )
}
