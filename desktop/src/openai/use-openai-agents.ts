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
  const [selected, setSelected] = useState("")
  const [hidden, setHidden] = useState<string[]>([])
  const [retainedTabs, setRetainedTabs] = useState<ChildTab[]>([])
  const [dismissedTabs, setDismissedTabs] = useState<string[]>([])
  const [cancelling, setCancelling] = useState("")
  const [actionError, setActionError] = useState("")
  const tabIncarnationRef = useRef("")
  const runningChildren = useMemo(
    () => projectOpenAIChildren(data?.agents ?? [], data?.surfaces ?? [], []),
    [data]
  )
  useEffect(() => {
    if (!data) return
    const incarnation = `${data.target_id}/${data.connection_generation}/${data.run_id}`
    const changedRun = tabIncarnationRef.current !== incarnation
    if (changedRun) {
      tabIncarnationRef.current = incarnation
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
        if (
          !surface ||
          (!isExecutingOpenAIAgent(agent.state) &&
            !isClosableAgent(agent.state))
        ) {
          known.delete(agent.id)
          continue
        }
        known.set(agent.id, {
          agent,
          surfaceId: surface.surface_id,
          live: isExecutingOpenAIAgent(agent.state),
        })
      }
      // Preserve a terminal tab only while the runtime still owns its native
      // surface. Once the surface is released (or the agent disappears), its
      // presentation history belongs in Agents, not the live WebView fanout.
      const present = new Set(data.agents.map((agent) => agent.id))
      const next = Array.from(known.values()).filter(
        (tab) => present.has(tab.agent.id) && activeSurfaces.has(tab.agent.id)
      )
      return JSON.stringify(previous) === JSON.stringify(next) ? previous : next
    })
  }, [data, runningChildren])
  const children = retainedTabs.filter(
    (tab) =>
      !hidden.includes(tab.agent.id) && !dismissedTabs.includes(tab.agent.id)
  )
  const terminalTabs = children.filter((tab) =>
    isClosableAgent(tab.agent.state)
  )
  const current =
    children.find((child) => child.agent.id === selected) ?? children[0]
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
