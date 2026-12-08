import { ArrowLeft, RefreshCw, Send, X } from "lucide-react"
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react"

import { AgentResultInspect } from "@/components/display/agent-result-inspect"
import { DetailSummary } from "@/components/display/detail-row"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { StateCut } from "@/components/keyframery/state-cut"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { CopyButton } from "@/components/ui/localmode/copy-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { formatUserTime } from "@/lib/user-time"

import {
  assertMatchingAgentDetail,
  type OperatorAgent,
  waitOperatorAgent,
} from "../client"
import { AgentReasoningInspect } from "./agent-reasoning-inspect"

export function AgentInspector({
  selected,
  details,
  detailsBusy,
  detailsError,
  selectedState,
  message,
  setMessage,
  sending,
  active,
  onClose,
  onRetry,
  onSend,
  targetId,
  generation,
  runId,
  onWaitResult,
  relatedAgents = [],
}: {
  selected: OperatorAgent
  details: Record<string, unknown> | null
  detailsBusy: boolean
  detailsError: string
  selectedState: string
  message: string
  setMessage: Dispatch<SetStateAction<string>>
  sending: boolean
  active: boolean
  onClose: () => void
  onRetry: () => void
  onSend: () => void
  targetId?: string
  generation?: number
  runId?: string
  onWaitResult: (result: Record<string, unknown>) => void
  relatedAgents?: readonly OperatorAgent[]
}) {
  const [waiting, setWaiting] = useState(false)
  const [waitError, setWaitError] = useState("")
  const epoch = useRef(0)
  useEffect(() => {
    const generationRef = epoch
    ++generationRef.current
    queueMicrotask(() => {
      setWaiting(false)
      setWaitError("")
    })
    return () => {
      ++generationRef.current
    }
  }, [targetId, generation, runId, selected.id])
  const waitForRevision = async () => {
    const revision = Number(details?.revision ?? selected.revision)
    if (
      !targetId ||
      !active ||
      !runId ||
      !Number.isSafeInteger(generation) ||
      !details ||
      waiting ||
      !Number.isSafeInteger(revision) ||
      revision < 0
    )
      return
    const current = epoch.current
    setWaiting(true)
    setWaitError("")
    try {
      const result = assertMatchingAgentDetail(
        (await waitOperatorAgent(targetId, selected.id, revision, {
          generation,
          runId,
        })) as unknown as Record<string, unknown>,
        selected
      )
      if (epoch.current === current) onWaitResult(result)
    } catch (cause) {
      if (epoch.current === current)
        setWaitError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (epoch.current === current) setWaiting(false)
    }
  }
  return (
    <Card
      key={selected.id}
      size="sm"
      role="complementary"
      aria-label="Agent inspect"
      data-agent-inspect
      className="flex h-full min-h-0 min-w-0 flex-col gap-0 overflow-hidden py-0"
    >
      <CardHeader className="shrink-0 border-b py-4">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back to agents"
            title="Back to agents"
            className="@min-[56rem]/panes:hidden"
            onClick={onClose}
          >
            <ArrowLeft />
          </Button>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <CardTitle>Agent inspect</CardTitle>
            <CardDescription className="font-mono text-xs break-all">
              {selected.id}
            </CardDescription>
          </div>
          <StateCut state={selectedState}>
            <SemanticStatusBadge status={selectedState} />
          </StateCut>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close agent inspect"
            title="Close agent inspect"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
      </CardHeader>
      <Tabs
        defaultValue="overview"
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <DetailTabsList
          aria-label="Agent inspector views"
          className="mx-4 shrink-0"
        >
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="result">Result</TabsTrigger>
          <TabsTrigger value="reasoning">Reasoning</TabsTrigger>
          <TabsTrigger value="raw">Raw JSON</TabsTrigger>
        </DetailTabsList>
        <ScrollArea className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!">
          <TabsContent
            value="overview"
            className="m-0 flex min-w-0 flex-col gap-4 p-4"
          >
            {detailsBusy ? (
              <Skeleton
                aria-label="Loading agent detail"
                className="h-24 w-full"
              />
            ) : null}
            {!detailsBusy && detailsError ? (
              <div
                role="alert"
                className="flex min-w-0 flex-col items-start gap-2"
              >
                <p className="break-words text-destructive">{detailsError}</p>
                <Button variant="outline" size="sm" onClick={onRetry}>
                  Retry details
                </Button>
              </div>
            ) : null}
            <DetailSummary
              items={[
                {
                  label: "Agent ID",
                  value: (
                    <span className="inline-flex min-w-0 items-center gap-2 break-all">
                      {selected.id}
                      <CopyButton value={selected.id} />
                    </span>
                  ),
                  mono: true,
                },
                {
                  label: "Backend",
                  value: String(details?.backend ?? selected.backend ?? "-"),
                },
                {
                  label: "Workspace",
                  value: String(
                    details?.workspace_id ?? selected.workspace_id ?? "-"
                  ),
                  mono: true,
                },
                {
                  label: "Model",
                  value: String(details?.model ?? selected.model ?? "-"),
                },
                {
                  label: "Parent",
                  value: String(
                    details?.parent_id ?? selected.parent_id ?? "-"
                  ),
                  mono: true,
                },
                {
                  label: "Depth",
                  value: String(details?.depth ?? selected.depth ?? "-"),
                },
                {
                  label: "Turn",
                  value: String(details?.turn ?? selected.turn ?? "-"),
                },
                {
                  label: "Revision",
                  value: String(details?.revision ?? selected.revision ?? "-"),
                },
                {
                  label: "Attempt generation",
                  value: String(
                    details?.attempt_generation ??
                      selected.attempt_generation ??
                      "-"
                  ),
                },
                {
                  label: "Recovery state",
                  value: String(
                    details?.recovery_state ?? selected.recovery_state ?? "-"
                  ),
                },
                {
                  label: "Recovery reason",
                  value: String(
                    details?.recovery_reason ?? selected.recovery_reason ?? "-"
                  ),
                },
                {
                  label: "In-flight tools",
                  value: String(
                    details?.inflight_tool_calls ??
                      selected.inflight_tool_calls ??
                      "0"
                  ),
                },
                {
                  label: "Attempt started",
                  value: formatUserTime(
                    String(
                      details?.attempt_started_at ??
                        selected.attempt_started_at ??
                        ""
                    ),
                    { variant: "full", fallback: "-" }
                  ),
                },
                {
                  label: "Created",
                  value: formatUserTime(
                    String(details?.created_at ?? selected.created_at ?? ""),
                    { variant: "full", fallback: "-" }
                  ),
                },
                {
                  label: "Updated",
                  value: formatUserTime(
                    String(details?.updated_at ?? selected.updated_at ?? ""),
                    { variant: "full", fallback: "-" }
                  ),
                },
              ]}
            />
            <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
              <h3 className="text-sm font-medium text-foreground">
                Managed tree
              </h3>
              <p>
                Parent:{" "}
                {String(
                  details?.parent_id ?? selected.parent_id ?? "Root agent"
                )}
              </p>
              <p>
                Children:{" "}
                {
                  relatedAgents.filter((item) => item.parent_id === selected.id)
                    .length
                }
              </p>
              {relatedAgents
                .filter((item) => item.parent_id === selected.id)
                .slice(0, 20)
                .map((item) => (
                  <p key={item.id} className="break-all">
                    {item.id} · {item.state} · attempt{" "}
                    {item.attempt_generation ?? "–"}
                  </p>
                ))}
            </div>
            <div className="flex flex-col items-start gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={
                  !active ||
                  !runId ||
                  !Number.isSafeInteger(generation) ||
                  !details ||
                  waiting
                }
                onClick={() => void waitForRevision()}
              >
                <RefreshCw data-icon="inline-start" />
                {waiting ? "Observing Go revision…" : "Wait for next revision"}
              </Button>
              <p className="text-xs text-muted-foreground">
                Bounded Go wait observes one revision change. Retry and
                scheduling remain Go-owned.
              </p>
              {waitError && (
                <p role="alert" className="text-xs text-destructive">
                  {waitError}
                </p>
              )}
            </div>
            {details?.error || selected.error ? (
              <div className="flex min-w-0 flex-col gap-2">
                <h3 className="text-sm font-medium text-destructive">Error</h3>
                <p className="text-sm break-words whitespace-pre-wrap text-destructive">
                  {String(details?.error ?? selected.error)}
                </p>
              </div>
            ) : null}
          </TabsContent>
          <TabsContent value="result" className="m-0 flex min-w-0 flex-col">
            <AgentResultInspect
              details={details}
              loading={detailsBusy}
              error={detailsError}
              onRetry={onRetry}
              scrollable={false}
              className="overflow-visible p-4"
            />
          </TabsContent>
          <TabsContent value="reasoning" className="m-0 min-w-0">
            <AgentReasoningInspect
              agentId={selected.id}
              targetId={targetId}
              generation={generation}
              runId={runId}
              active={active}
            />
          </TabsContent>
          <TabsContent value="raw" className="m-0 min-w-0 p-4">
            {detailsBusy ? (
              <Skeleton
                aria-label="Loading agent JSON"
                className="h-24 w-full"
              />
            ) : (
              <JsonViewer value={details ?? selected} />
            )}
          </TabsContent>
        </ScrollArea>
      </Tabs>
      {details && !detailsBusy && !detailsError && selectedState === "idle" ? (
        <CardContent className="flex shrink-0 flex-col gap-2 border-t p-4">
          <Textarea
            aria-label="Agent follow-up message"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            rows={2}
            placeholder="Send another turn to an idle agent"
            disabled={!active || sending}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              Idle · Ready for follow-up
            </span>
            <Button
              size="sm"
              disabled={!active || !message.trim() || sending}
              onClick={onSend}
            >
              <Send data-icon="inline-start" /> Send
            </Button>
          </div>
        </CardContent>
      ) : null}
    </Card>
  )
}
