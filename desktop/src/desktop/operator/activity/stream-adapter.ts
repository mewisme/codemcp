import type { DevToolsEventLike } from "@/components/ui/localmode/event-log-viewer"
import type { DesktopOperatorStream } from "@/desktop/native/operator"

/** Allowlist only presentation-safe canonical fields; never forward raw payloads. */
export function toLocalmodeEvents(
  stream: DesktopOperatorStream | undefined,
  workspaceId?: string
): DevToolsEventLike[] {
  return (stream?.events ?? [])
    .filter((event) => !workspaceId || event.workspace_id === workspaceId)
    .slice(-160)
    .map((event, index) => {
      const kind = event.event ?? event.type ?? event.kind
      const timestamp = event.time ?? event.timestamp
      return {
        id: index,
        type: typeof kind === "string" && kind ? kind : "runtime:event",
        timestamp: typeof timestamp === "string" ? timestamp : "",
        data: {
          ...(typeof event.status === "string" ? { status: event.status } : {}),
          ...(typeof event.message === "string"
            ? { message: event.message }
            : {}),
          ...(typeof event.tool === "string" ? { tool: event.tool } : {}),
          ...(typeof event.agent_id === "string"
            ? { agent_id: event.agent_id }
            : {}),
          ...(typeof event.workspace_id === "string"
            ? { workspace_id: event.workspace_id }
            : {}),
        },
      }
    })
}
