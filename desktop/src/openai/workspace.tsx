import { useCallback, useEffect, useLayoutEffect, useState } from "react"

import { type DesktopOpenAIState, resyncDesktopOpenAIState } from "@/native"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"
import { useStatusToast } from "@/shell/use-status-toast"

import { useNativeSurfaceResize } from "./use-native-resize"
import { useOpenAIAgents } from "./use-openai-agents"
import { useOpenAIAppearance } from "./use-openai-appearance"
import { useOpenAIPrompts } from "./use-openai-prompts"
import { useOpenAISession } from "./use-openai-session"
import { useOpenAIState } from "./use-openai-state"
import { OpenAIWorkspacePanels } from "./workspace-panels"
import { OpenAIWorkspaceToolbar } from "./workspace-toolbar"

type WorkspaceProps = {
  phase: DesktopShellPhase
  targetId: string
  panels: Record<string, number>
  collapsed: boolean
  obscured: boolean
  menuPresentationReady?: boolean
  onMenuOpenChange?: (open: boolean) => void
  onPanelsChange: (value: Record<string, number>) => void
  onCollapsedChange: (value: boolean) => void
}

export function DesktopOpenAIWorkspace(props: WorkspaceProps) {
  return <TargetOpenAIWorkspace key={props.targetId} {...props} />
}

function TargetOpenAIWorkspace({
  phase,
  targetId,
  panels,
  collapsed,
  obscured,
  menuPresentationReady = true,
  onMenuOpenChange,
  onPanelsChange,
  onCollapsedChange,
}: WorkspaceProps) {
  const connected = phase === "connected"
  const { data, error, refresh } = useOpenAIState(connected, targetId)
  const primary = data?.surfaces.find(
    (surface) =>
      surface.owner === "launcher_primary" && surface.state === "acquired"
  )
  const primaryId = primary?.surface_id
  const agents = useOpenAIAgents({ data, connected, targetId, refresh })
  const { actionError, setActionError, current } = agents
  const session = useOpenAISession({
    connected,
    targetId,
    data,
    primaryId,
    refresh,
    setActionError,
  })
  const { chatGPTStatus } = session
  const [primaryRevealNonce, setPrimaryRevealNonce] = useState(0)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const prompts = useOpenAIPrompts({
    connected,
    primaryId,
    primaryWorkspaceId: primary?.workspace_id,
    data,
    targetId,
  })
  const { promptScopeMenuOpen, onPrimarySurfaceReady } = prompts
  const appearance = useOpenAIAppearance({
    connected,
    primaryId,
    data,
    targetId,
    chatGPTStatus,
    primaryRevealNonce,
  })
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false)
  // Native WebView2 children are composited above HTML portals. While a menu
  // overlaps their bounds, suspend the surface instead of rendering the menu
  // behind an opaque child window. Reactivate it when the menu closes.
  const menuOccluded =
    detailsOpen || tabMenuOpen || overflowMenuOpen || promptScopeMenuOpen
  useLayoutEffect(() => {
    onMenuOpenChange?.(menuOccluded)
    return () => onMenuOpenChange?.(false)
  }, [menuOccluded, onMenuOpenChange])
  const fanoutVisible = connected && !collapsed
  const activeChildId =
    fanoutVisible && data?.synchronized && current?.live
      ? current.surfaceId
      : undefined
  const { resizePhase, beginResize, endResize, nativeSurfaceReady } =
    useNativeSurfaceResize({ primaryId, activeChildId, connected, obscured })
  const onNativeSurfaceReady = useCallback(
    (surfaceId: string) => {
      nativeSurfaceReady(surfaceId)
      if (surfaceId === primaryId) onPrimarySurfaceReady(surfaceId)
    },
    [nativeSurfaceReady, primaryId, onPrimarySurfaceReady]
  )

  return (
    <section
      aria-label="OpenAI Workspace"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
    >
      <OpenAIStateToast
        key={`${connected}:${data?.synchronized}:${data?.run_id}:${data?.connection_generation}`}
        connected={connected}
        data={data}
        actionError={actionError}
        error={error}
        refresh={refresh}
      />
      <OpenAIWorkspaceToolbar
        {...agents}
        {...session}
        {...prompts}
        {...appearance}
        connected={connected}
        primary={primary}
        primaryId={primaryId}
        menuPresentationReady={menuPresentationReady}
        detailsOpen={detailsOpen}
        setDetailsOpen={setDetailsOpen}
        collapsed={collapsed}
        onCollapsedChange={onCollapsedChange}
        obscured={obscured}
        resizePhase={resizePhase}
        setPrimaryRevealNonce={setPrimaryRevealNonce}
        refresh={refresh}
      />
      <OpenAIWorkspacePanels
        targetId={targetId}
        connectionGeneration={data?.connection_generation}
        runId={data?.run_id}
        synchronized={data?.synchronized === true}
        panels={panels}
        collapsed={collapsed}
        obscured={obscured}
        menuPresentationReady={menuPresentationReady}
        onPanelsChange={onPanelsChange}
        onCollapsedChange={onCollapsedChange}
        agents={agents}
        chatGPTStatus={chatGPTStatus}
        verifiedSurfaceReady={session.verifiedSurfaceReady}
        primary={primary}
        connected={connected}
        primaryRevealNonce={primaryRevealNonce}
        menuOccluded={menuOccluded}
        resizePhase={resizePhase}
        beginResize={beginResize}
        endResize={endResize}
        nativeSurfaceReady={onNativeSurfaceReady}
        tabMenuOpen={tabMenuOpen}
        setTabMenuOpen={setTabMenuOpen}
        setOverflowMenuOpen={setOverflowMenuOpen}
      />
    </section>
  )
}

function OpenAIStateToast({
  connected,
  data,
  actionError,
  error,
  refresh,
}: {
  connected: boolean
  data: DesktopOpenAIState | null
  actionError: string
  error: string
  refresh: () => void
}) {
  const [syncOverdue, setSyncOverdue] = useState(false)
  const [syncRetryEpoch, setSyncRetryEpoch] = useState(0)
  const [syncRetryError, setSyncRetryError] = useState("")
  const syncPending = connected && data?.synchronized === false
  useEffect(() => {
    if (!syncPending) return
    const timer = window.setTimeout(() => setSyncOverdue(true), 12_000)
    return () => window.clearTimeout(timer)
  }, [syncPending, syncRetryEpoch])
  const syncFailed =
    syncPending &&
    (syncOverdue || Boolean(data?.sync_error) || Boolean(syncRetryError))
  const retrySync = () => {
    if (!data) return
    setSyncOverdue(false)
    setSyncRetryError("")
    setSyncRetryEpoch((value) => value + 1)
    void resyncDesktopOpenAIState(data)
      .then(refresh)
      .catch((reason: unknown) => {
        setSyncRetryError(
          reason instanceof Error ? reason.message : String(reason)
        )
      })
  }
  useStatusToast({
    id: "desktop-openai-state",
    level: actionError || error || syncFailed ? "error" : "info",
    message:
      connected &&
      (actionError ||
        error ||
        (data &&
          !data.synchronized &&
          (syncFailed
            ? syncRetryError ||
              data.sync_error ||
              "Native managed-agent synchronization timed out."
            : "Synchronizing native managed-agent state with the active runtime."))),
    action:
      syncFailed && !actionError && !error
        ? { label: "Retry", onClick: retrySync }
        : undefined,
  })
  return null
}
