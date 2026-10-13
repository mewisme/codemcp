import { useEffect, useState } from "react"

import { ScrollArea } from "@/components/ui/custom/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type {
  ExecutionFeedEvent,
  ExecutionInfo,
  ExecutionSnapshot as ExecutionDetailSnapshot,
  ToolCallDetail,
} from "@/lib/api-types"
import { cn } from "@/lib/utils"

import { loadExecutionDetail, loadToolCallDetail } from "./api"
import { buildDetailSections } from "./detail-projection"
import { DetailSection } from "./detail-section"
import { resolveSelected } from "./selectors"
import type { ToolRecord } from "./stream"
import type { SelectedItem } from "./types"

export function DetailBody({
  selected,
  detail,
  executionEvents,
  fill = false,
}: {
  selected: SelectedItem | null
  detail: ReturnType<typeof resolveSelected> | null
  executionEvents: ExecutionFeedEvent[]
  fill?: boolean
}) {
  const [canonical, setCanonical] = useState<
    ToolCallDetail | ExecutionDetailSnapshot | null
  >(null)
  const [canonicalError, setCanonicalError] = useState("")
  const detailFeed = detail?.feed ?? selected?.feed
  const detailID =
    selected && selected.feed !== "runtime"
      ? selected.key
      : detail?.value
        ? detail.feed === "tools"
          ? (detail.value as ToolRecord).call_id
          : detail.feed === "executions"
            ? (detail.value as ExecutionInfo).id
            : ""
        : ""
  const revision = detail?.value
    ? detail.feed === "tools"
      ? ((detail.value as ToolRecord).latest.sequence ?? 0)
      : detail.feed === "executions"
        ? executionEvents
            .filter(
              (event) =>
                event.execution_id === (detail.value as ExecutionInfo).id
            )
            .reduce((latest, event) => Math.max(latest, event.sequence || 0), 0)
        : 0
    : 0
  useEffect(() => {
    let active = true
    if (!detailID || !detailFeed || detailFeed === "runtime")
      return () => {
        active = false
      }
    const request =
      detailFeed === "tools"
        ? loadToolCallDetail(detailID)
        : loadExecutionDetail(detailID)
    void request
      .then((value) => {
        if (active) {
          setCanonical(value)
          setCanonicalError("")
        }
      })
      .catch((value) => {
        if (active)
          setCanonicalError(
            value instanceof Error ? value.message : String(value)
          )
      })
    return () => {
      active = false
    }
  }, [detailFeed, detailID, revision])
  let resolvedDetail = detail
  if (
    !resolvedDetail?.value &&
    selected?.feed === "executions" &&
    canonical &&
    "execution" in canonical
  ) {
    resolvedDetail = {
      feed: "executions" as const,
      value: canonical.execution,
      events: [],
    }
  }
  if (!resolvedDetail?.value) {
    if (detailID && !canonicalError)
      return (
        <p className="text-sm text-muted-foreground">
          Loading execution detail…
        </p>
      )
    return (
      <p className="text-sm text-muted-foreground">
        {canonicalError || "This event is no longer in the retained view."}
      </p>
    )
  }
  const sections = buildDetailSections(
    resolvedDetail,
    executionEvents,
    canonical,
    canonicalError
  )
  return (
    <Tabs
      defaultValue="summary"
      className={cn("gap-3", fill && "h-full min-h-0")}
    >
      <TabsList
        aria-label="Activity detail"
        className="shrink-0 justify-start"
        variant="line"
      >
        <TabsTrigger className="flex-none px-2.5" value="summary">
          Summary
        </TabsTrigger>
        <TabsTrigger className="flex-none px-2.5" value="request">
          Request
        </TabsTrigger>
        <TabsTrigger className="flex-none px-2.5" value="response">
          Response
        </TabsTrigger>
        <TabsTrigger className="flex-none px-2.5" value="more">
          More
        </TabsTrigger>
      </TabsList>
      <DetailTab value="summary" fill={fill}>
        {sections.summary}
      </DetailTab>
      <DetailTab value="request" fill={fill}>
        <DetailSection
          value={sections.request}
          empty="No request payload is available for this event."
        />
      </DetailTab>
      <DetailTab value="response" fill={fill}>
        <DetailSection
          value={sections.response}
          empty="No response payload is available for this event."
        />
      </DetailTab>
      <DetailTab value="more" fill={fill}>
        <MoreDetail metadata={sections.metadata} raw={sections.raw} />
      </DetailTab>
    </Tabs>
  )
}

function MoreDetail({
  metadata,
  raw,
}: {
  metadata: React.ReactNode | unknown
  raw: React.ReactNode | unknown
}) {
  return (
    <Tabs defaultValue="metadata" className="gap-3">
      <TabsList
        aria-label="More detail"
        className="justify-start"
        variant="line"
      >
        <TabsTrigger className="flex-none px-2.5" value="metadata">
          Metadata
        </TabsTrigger>
        <TabsTrigger className="flex-none px-2.5" value="raw">
          Raw
        </TabsTrigger>
      </TabsList>
      <TabsContent value="metadata">
        <DetailSection
          value={metadata}
          empty="No additional metadata is available."
        />
      </TabsContent>
      <TabsContent value="raw">
        <DetailSection
          value={raw}
          empty="No safe raw projection is available."
        />
      </TabsContent>
    </Tabs>
  )
}

function DetailTab({
  value,
  fill,
  children,
}: {
  value: string
  fill: boolean
  children: React.ReactNode
}) {
  if (!fill) return <TabsContent value={value}>{children}</TabsContent>
  return (
    <TabsContent value={value} className="min-h-0 flex-1 overflow-hidden">
      <ScrollArea
        scrollbars="both"
        className="h-full min-h-0 max-w-full min-w-0"
      >
        <div className="min-h-full max-w-full min-w-0 pr-2 pb-3">
          {children}
        </div>
      </ScrollArea>
    </TabsContent>
  )
}
