import { JsonViewer } from "@/components/display/json-viewer"

export function DetailSection({
  value,
  empty,
}: {
  value: React.ReactNode | unknown
  empty: string
}) {
  if (value == null || value === "")
    return empty ? (
      <p className="py-3 text-sm text-muted-foreground">{empty}</p>
    ) : null
  if (isReactNode(value)) return value
  return <JsonViewer value={value} nativeUnbounded />
}

function isReactNode(value: unknown): value is React.ReactNode {
  return Boolean(
    value &&
    typeof value === "object" &&
    "$$typeof" in (value as Record<string, unknown>)
  )
}
