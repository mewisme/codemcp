import { ChevronDown, ChevronRight } from "lucide-react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import { Tabs, TabsTrigger } from "@/components/ui/tabs"

import { CopyButton } from "./copy-button"
import { DetailTabsList } from "./detail-tabs-list"

type JsonMode = "tree" | "raw"

export function JsonViewer({
  value,
  nativeUnbounded = false,
  mode = nativeUnbounded ? "raw" : "tree",
}: {
  value: unknown
  nativeUnbounded?: boolean
  mode?: JsonMode
}) {
  const [view, setView] = useState<JsonMode>(mode)
  const text = JSON.stringify(value ?? null, null, 2)
  const content =
    view === "tree" ? (
      <div className="box-border w-full max-w-full min-w-0 p-3 font-mono text-xs leading-6">
        <JsonNode name={null} value={value ?? null} depth={0} />
      </div>
    ) : (
      <pre className="m-0 box-border w-full max-w-full min-w-0 p-4 font-mono text-[13px] leading-relaxed [overflow-wrap:anywhere] break-words whitespace-pre-wrap">
        <code>{text}</code>
      </pre>
    )

  return (
    <div className="box-border w-full max-w-full min-w-0 overflow-hidden rounded-lg border bg-muted/20">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <span className="text-xs font-medium text-muted-foreground">JSON</span>
        <div className="flex items-center gap-2">
          <Tabs value={view} onValueChange={(next) => setView(next as JsonMode)}>
            <DetailTabsList aria-label="JSON view" className="h-7">
              <TabsTrigger value="tree" className="px-3 text-xs">
                Tree
              </TabsTrigger>
              <TabsTrigger value="raw" className="px-3 text-xs">
                Raw
              </TabsTrigger>
            </DetailTabsList>
          </Tabs>
          <CopyButton value={text} label="Copy JSON" />
        </div>
      </div>
      <div
        data-slot="json-scroll-viewport"
        data-json-mode={view}
        tabIndex={0}
        aria-label="JSON content"
        className="box-border w-full max-w-full min-w-0 [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {content}
      </div>
    </div>
  )
}

function JsonNode({
  name,
  value,
  depth,
}: {
  name: string | null
  value: unknown
  depth: number
}) {
  const [expanded, setExpanded] = useState(depth < 2)
  const structured = value !== null && typeof value === "object"
  if (!structured) {
    return (
      <div className="flex w-full max-w-full min-w-0 flex-wrap items-baseline gap-x-1 [overflow-wrap:anywhere] break-words">
        {name !== null ? (
          <span className="min-w-0 [overflow-wrap:anywhere] break-words text-muted-foreground">
            {JSON.stringify(name)}:
          </span>
        ) : null}
        <span
          className={
            "max-w-full min-w-0 [overflow-wrap:anywhere] break-all whitespace-normal " +
            (typeof value === "string"
              ? "text-emerald-600 dark:text-emerald-400"
              : "text-blue-600 dark:text-blue-400")
          }
        >
          {JSON.stringify(value) ?? "null"}
        </span>
      </div>
    )
  }

  const entries = Object.entries(value as Record<string, unknown>)
  const array = Array.isArray(value)
  return (
    <div className="box-border w-full max-w-full min-w-0">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={expanded}
        aria-label={name === null ? "Toggle JSON root" : `Toggle ${name}`}
        className="h-auto min-h-6 max-w-full min-w-0 flex-wrap justify-start gap-1 px-1 py-0.5 text-left font-mono text-xs [overflow-wrap:anywhere] whitespace-normal"
        onClick={() => setExpanded((previous) => !previous)}
      >
        {expanded ? (
          <ChevronDown className="size-3.5" />
        ) : (
          <ChevronRight className="size-3.5" />
        )}
        {name !== null ? (
          <span className="min-w-0 [overflow-wrap:anywhere] break-words text-muted-foreground">
            {JSON.stringify(name)}:
          </span>
        ) : null}
        <span>{array ? "[" : "{"}</span>
        {!expanded ? (
          <span className="text-muted-foreground">
            {entries.length} {array ? "items" : "keys"} {array ? "]" : "}"}
          </span>
        ) : null}
      </Button>
      {expanded ? (
        <div className="box-border w-full max-w-full min-w-0 border-l border-border/60 pl-3">
          {entries.map(([key, child]) => (
            <JsonNode key={key} name={key} value={child} depth={depth + 1} />
          ))}
          <span className="text-muted-foreground">{array ? "]" : "}"}</span>
        </div>
      ) : null}
    </div>
  )
}
