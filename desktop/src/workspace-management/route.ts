import type { ResourceKind } from "./model"

export function readRoute(pathname: string): {
  kind: ResourceKind
  id: string | null
} {
  const segments = pathname.split("/").filter(Boolean)
  if (segments[0] !== "workspaces") return { kind: "workspaces", id: null }
  if (segments[1] === "containers")
    return {
      kind: "containers",
      id: segments[2] ? decodeURIComponent(segments[2]) : null,
    }
  return {
    kind: "workspaces",
    id: segments[1] ? decodeURIComponent(segments[1]) : null,
  }
}
export function resourcePath(kind: ResourceKind, id?: string) {
  if (kind === "containers")
    return id
      ? `/workspaces/containers/${encodeURIComponent(id)}`
      : "/workspaces/containers"
  return id ? `/workspaces/${encodeURIComponent(id)}` : "/workspaces"
}
