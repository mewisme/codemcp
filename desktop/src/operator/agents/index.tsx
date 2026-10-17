import { useEffect, useRef, useState } from "react"

import type { DesktopAgentSnapshot } from "@/native/operator"

import { DesktopConfirmation } from "../../shell/desktop-confirmation"
import { useStatusToast } from "../../shell/use-status-toast"
import type { OperatorAgent } from "../client"
import { useAgentActions } from "./actions"
import { AgentInspector } from "./agent-inspector"
import { AgentList } from "./agent-list"
import { useAgentDetails } from "./details-state"
import { useAgentFilters, useAgentList } from "./list-state"

export interface DesktopAgentsPageProps {
  agents?: readonly DesktopAgentSnapshot[]
  workspaceId?: string
  focusId?: string
  targetId?: string
  generation?: number
  runId?: string
  connected?: boolean
  loading?: boolean
  error?: string
}

export function DesktopAgentsPage({
  agents: provided,
  workspaceId,
  focusId,
  targetId,
  generation,
  runId,
  connected = false,
  loading: externalLoading,
  error: externalError,
}: DesktopAgentsPageProps) {
  const [message, setMessage] = useState("")
  const detailFlow = useAgentDetails({
    targetId,
    connected,
    generation,
    runId,
    onResetMessage: () => setMessage(""),
  })
  const {
    selected,
    setSelected,
    details,
    setDetails,
    detailsBusy,
    detailsError,
    showDetails,
    retryDetails,
    closeDetails,
  } = detailFlow
  const lastFocusedAgent = useRef("")

  const { agents, loading, error, epoch, active, setRefreshCount } =
    useAgentList({
      provided,
      workspaceId,
      targetId,
      generation,
      runId,
      connected,
    })
  const { sending, cancelTarget, setCancelTarget, send, cancelAgent } =
    useAgentActions({
      targetId,
      generation,
      runId,
      active,
      selected,
      setSelected,
      details,
      setDetails,
      detailsBusy,
      detailsError,
      message,
      setMessage,
      epoch,
      setRefreshCount,
    })
  const sourceAgents: readonly OperatorAgent[] = provided ?? agents
  const filters = useAgentFilters(sourceAgents, workspaceId)
  useStatusToast({
    id: "desktop-agent-list-error",
    message: error || externalError,
  })
  useStatusToast({
    id: "desktop-agent-details-error",
    message:
      selected && detailsError ? `${selected.id}: ${detailsError}` : null,
  })

  useEffect(() => {
    if (!focusId) {
      lastFocusedAgent.current = ""
      return
    }
    if (!active) return
    const focusKey = `${targetId}:${generation ?? ""}:${runId ?? ""}:${focusId}`
    if (lastFocusedAgent.current === focusKey) return
    const agent = (provided ?? agents).find(
      (item) =>
        item.id === focusId &&
        (!workspaceId || item.workspace_id === workspaceId)
    )
    if (agent) {
      lastFocusedAgent.current = focusKey
      // Opening details is a canonical Go read, never an agent mutation.
      void showDetails(agent)
    }
    // Only react to a resolved, Go-owned row and a new deep-link destination.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    focusId,
    agents,
    provided,
    active,
    workspaceId,
    targetId,
    generation,
    runId,
  ])

  const selectedState = String(details?.state ?? selected?.state ?? "")

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col">
      <div
        className={
          selected
            ? "grid min-h-0 min-w-0 flex-1 items-stretch gap-4 @min-[56rem]/panes:grid-cols-[minmax(0,1fr)_minmax(22rem,0.9fr)]"
            : "min-h-0 min-w-0 flex-1"
        }
      >
        <AgentList
          selected={selected}
          filters={filters}
          active={active}
          targetId={targetId}
          generation={generation}
          runId={runId}
          workspaceId={workspaceId}
          loading={loading}
          externalLoading={externalLoading}
          onInspect={(agent) => void showDetails(agent)}
          onCancel={setCancelTarget}
          onRefresh={() => setRefreshCount((value) => value + 1)}
          onCreated={() => setRefreshCount((value) => value + 1)}
        />
        {selected ? (
          <AgentInspector
            key={`${targetId}:${generation}:${runId}:${selected.id}`}
            selected={selected}
            details={details}
            detailsBusy={detailsBusy}
            detailsError={detailsError}
            selectedState={selectedState}
            message={message}
            setMessage={setMessage}
            sending={sending}
            active={active}
            onClose={closeDetails}
            onRetry={() => void retryDetails()}
            onSend={() => void send()}
            targetId={targetId}
            generation={generation}
            runId={runId}
            onWaitResult={(result) => {
              setDetails(result)
              setRefreshCount((value) => value + 1)
            }}
            relatedAgents={sourceAgents}
          />
        ) : null}
      </div>
      <DesktopConfirmation
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null)
        }}
        title="Cancel managed agent?"
        description={`Cancel ${cancelTarget?.id ?? ""}? CodeMCP Go owns the cancellation decision and effects.`}
        cancelLabel="Keep running"
        confirmLabel="Cancel agent"
        destructive
        onConfirm={() => void cancelAgent()}
      />
    </section>
  )
}
