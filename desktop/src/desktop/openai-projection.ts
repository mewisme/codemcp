import type { DesktopAgentSnapshot, DesktopAgentSurface } from "./native"

export type ChildTab = {
  agent: DesktopAgentSnapshot
  surfaceId: string
  live: boolean
}

export function projectOpenAIChildren(
  agents: DesktopAgentSnapshot[],
  surfaces: DesktopAgentSurface[],
  known: Record<string, string>,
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
        (association.has(agent.id) || known[agent.id]) &&
        !hidden.includes(agent.id)
    )
    .map((agent) => ({
      agent,
      surfaceId: association.get(agent.id)?.surfaceId ?? known[agent.id],
      live: association.get(agent.id)?.live ?? false,
    }))
    .sort((a, b) => a.agent.id.localeCompare(b.agent.id))
}
