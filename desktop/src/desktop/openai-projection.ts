import type { DesktopAgentSnapshot } from "@/desktop/native/operator"
import type { DesktopAgentSurface } from "@/desktop/native/surfaces"

export type ChildTab = {
  agent: DesktopAgentSnapshot
  surfaceId: string
  live: boolean
}

// Only actively executing managed agents belong in the native fanout. Idle
// agents can resume later; terminal agents remain in runtime history, but
// neither should retain a Desktop WebView panel or a stale tab.
const executingStates = new Set(["starting", "working"])

export function isExecutingOpenAIAgent(state: string): boolean {
  return executingStates.has(state.toLowerCase())
}

export function projectOpenAIChildren(
  agents: DesktopAgentSnapshot[],
  surfaces: DesktopAgentSurface[],
  hidden: string[]
): ChildTab[] {
  const association = new Map<string, { surfaceId: string; live: boolean }>()
  for (const surface of surfaces) {
    if (surface.owner !== "managed_agent") continue
    const live = surface.state === "acquired"
    if (live || !association.has(surface.agent_id)) {
      association.set(surface.agent_id, { surfaceId: surface.surface_id, live })
    }
  }
  return agents
    .filter(
      (agent) =>
        isExecutingOpenAIAgent(agent.state) &&
        association.get(agent.id)?.live === true &&
        !hidden.includes(agent.id)
    )
    .map((agent) => ({
      agent,
      surfaceId: association.get(agent.id)!.surfaceId,
      live: true,
    }))
    .sort((a, b) => a.agent.id.localeCompare(b.agent.id))
}
