import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  type DesktopOpenAIState,
  invokeDesktopRuntimeOperation,
} from "@/native"

import {
  type ChildTab,
  isExecutingOpenAIAgent,
  projectOpenAIChildren,
} from "./openai-projection"

// Closing a tab only dismisses presentation history. Transitional states
// are not terminal and must not expose a misleading Close action.
const closableAgentStates = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "blocked",
  "partial",
  "expired",
  "released",
])

export function isClosableAgent(state: string): boolean {
  return closableAgentStates.has(state.toLowerCase())
}

export function useOpenAIAgents({
  data,
  connected,
  targetId,
  refresh,
}: {
  data: DesktopOpenAIState | null
  connected: boolean
  targetId: string
  refresh: () => void
}) {
  const [selected, setSelectedState] = useState("")
  const [unreadIds, setUnreadIds] = useState<string[]>([])
  const observedUpdatesRef = useRef(new Map<string, string>())
  const observedIncarnationRef = useRef("")
  const setSelected = useCallback((agentId: string) => {
    setSelectedState(agentId)
    setUnreadIds((previous) => previous.filter((id) => id !== agentId))
  }, [])
  const [hidden, setHidden] = useState<string[]>([])
  const [retainedTabs, setRetainedTabs] = useState<ChildTab[]>([])
  const [retainedIncarnation, setRetainedIncarnation] = useState("")
  const [dismissedTabs, setDismissedTabs] = useState<string[]>([])
  const [cancelling, setCancelling] = useState("")
  const [actionError, setActionError] = useState("")
  const tabIncarnationRef = useRef("")
  const runningChildren = useMemo(
    () => projectOpenAIChildren(data?.agents ?? [], data?.surfaces ?? [], []),
    [data]
  )
  useEffect(() => {
    if (
      !data ||
      !data.run_id ||
      !data.synchronized ||
      data.target_id !== targetId
    )
      return
    const incarnation = `${data.target_id}/${data.connection_generation}/${data.run_id}`
    const changedRun = tabIncarnationRef.current !== incarnation
    if (changedRun) {
      tabIncarnationRef.current = incarnation
      setRetainedIncarnation(incarnation)
      setHidden([])
      setDismissedTabs([])
    }
    setRetainedTabs((previous) => {
      const activeSurfaces = new Map(
        data.surfaces
          .filter(
            (surface) =>
              surface.owner === "managed_agent" && surface.state === "acquired"
          )
          .map((surface) => [surface.agent_id, surface])
      )
      const known = new Map(
        (changedRun ? [] : previous).map((tab) => [tab.agent.id, tab])
      )
      for (const tab of runningChildren) known.set(tab.agent.id, tab)
      for (const agent of data.agents) {
        if (!known.has(agent.id)) continue
        const surface = activeSurfaces.get(agent.id)
        // Native WebView ownership is independent of this tab's history.
        // Never retain a stale surface ID after the native host releases it.
        const live = Boolean(surface && isExecutingOpenAIAgent(agent.state))
        known.set(agent.id, {
          agent,
          surfaceId: live ? surface!.surface_id : "",
          live,
        })
      }
      // Completed/failed/partial tabs survive both WebView release and a later
      // omission from the stream. Unknown *running* agents cannot own tabs.
      // The authoritative run/connection identity above resets this history.
      const present = new Set(data.agents.map((agent) => agent.id))
      const next = Array.from(known.values()).filter(
        (tab) => present.has(tab.agent.id) || isClosableAgent(tab.agent.state)
      )
      return JSON.stringify(previous) === JSON.stringify(next) ? previous : next
    })
  }, [data, runningChildren, targetId])
  const currentIncarnation = data?.run_id
    ? `${data.target_id}/${data.connection_generation}/${data.run_id}`
    : ""
  const tabsForRun =
    connected && retainedIncarnation === currentIncarnation
      ? retainedTabs
      : []
  const children = tabsForRun.filter(
    (tab) =>
      !hidden.includes(tab.agent.id) && !dismissedTabs.includes(tab.agent.id)
  )
  const terminalTabs = children.filter(
    (tab) =>
      isClosableAgent(tab.agent.state) &&
      tab.agent.state.toLowerCase() !== "idle"
  )
  const current =
    children.find((child) => child.agent.id === selected) ?? children[0]
  useEffect(() => {
    if (
      !connected ||
      !data?.run_id ||
      !data.synchronized ||
      data.target_id !== targetId
    ) return
    const incarnation = `${data.target_id}/${data.connection_generation}/${data.run_id}`
    const changedRun = observedIncarnationRef.current !== incarnation
    if (changedRun) {
      observedIncarnationRef.current = incarnation
      observedUpdatesRef.current.clear()
    }
    const pending = new Set(changedRun ? [] : unreadIds)
    for (const agent of data.agents) {
      const signature = JSON.stringify([
        agent.revision,
        agent.turn,
        agent.state,
        agent.attempt_generation,
        agent.title,
      ])
      const previous = observedUpdatesRef.current.get(agent.id)
      if (previous !== undefined && previous !== signature && agent.id !== current?.agent.id) {
        pending.add(agent.id)
      }
      observedUpdatesRef.current.set(agent.id, signature)
    }
    if (current) pending.delete(current.agent.id)
    const next = Array.from(pending)
    if (changedRun || next.length !== unreadIds.length || next.some((id) => !unreadIds.includes(id))) {
      setUnreadIds(next)
    }
  }, [connected, current?.agent.id, data, targetId, unreadIds])

  const hiddenRunning = runningChildren.filter(({ agent }) =>
    hidden.includes(agent.id)
  ).length
  const cancelAgent = useCallback(
    async (agentId: string) => {
      // The projected native stream is authoritative for the active run.
      // Never allow an unbound WebView action to target a replacement runtime.
      if (
        !data?.run_id ||
        data.target_id !== targetId ||
        !connected ||
        !data.synchronized
      ) {
        setActionError("Runtime session changed; refresh the OpenAI workspace.")
        return
      }
      setActionError("")
      setCancelling(agentId)
      try {
        await invokeDesktopRuntimeOperation(
          "managed-agent.cancel",
          { agent_id: agentId },
          false,
          targetId,
          data.connection_generation,
          data.run_id
        )
        refresh()
      } catch (value) {
        setActionError(value instanceof Error ? value.message : String(value))
      } finally {
        setCancelling("")
      }
    },
    [refresh, data, targetId, connected]
  )

  return {
    selected,
    setSelected,
    unreadIds,
    hidden,
    setHidden,
    dismissedTabs,
    setDismissedTabs,
    cancelling,
    actionError,
    setActionError,
    children,
    current,
    terminalTabs,
    hiddenRunning,
    cancelAgent,
  }
}
