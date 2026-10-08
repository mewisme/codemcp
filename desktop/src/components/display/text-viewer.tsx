import { ScrollArea } from "@/components/ui/scroll-area"

export function TextViewer({
  value,
  maxHeight = "36rem",
  nativeUnbounded = false,
}: {
  value: string
  maxHeight?: string | null
  nativeUnbounded?: boolean
}) {
  const content = (
    <pre className="m-0 w-max min-w-full p-4 font-mono text-[13px] leading-relaxed whitespace-pre">
      <code>{value}</code>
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
          className="max-w-full min-w-0"
          style={maxHeight ? { maxHeight } : undefined}
        >
          {content}
        </ScrollArea>
      )}
    </div>
  )
}
