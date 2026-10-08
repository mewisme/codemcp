import { ScrollArea } from "@/components/ui/custom/scroll-area"

export function JsonViewer({
  value,
  maxHeight = "24rem",
  nativeUnbounded = false,
}: {
  value: unknown
  maxHeight?: string | null
  nativeUnbounded?: boolean
}) {
  const text = JSON.stringify(value ?? null, null, 2)
  const content = (
    <pre className="m-0 w-max min-w-full p-4 font-mono text-[13px] leading-relaxed whitespace-pre">
      <code>{text}</code>
    </pre>
  )
  return (
    <div className="max-w-full min-w-0 overflow-hidden rounded-lg border bg-background">
      {!maxHeight && nativeUnbounded ? (
        <div
          className="max-w-full min-w-0 overflow-x-auto overscroll-x-contain"
          style={{ WebkitOverflowScrolling: "touch" }}
        >
          {content}
        </div>
      ) : (
        <ScrollArea
          scrollbars="both"
          className="max-w-full min-w-0 overflow-hidden"
          style={maxHeight ? { maxHeight } : undefined}
        >
          {content}
        </ScrollArea>
      )}
    </div>
  )
}
