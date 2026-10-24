const danger = new Set([
  "blocked",
  "cancelled",
  "denied",
  "disconnected",
  "error",
  "expired",
  "failed",
  "offline",
  "timed_out",
  "unavailable",
  "unreachable",
])

const success = new Set([
  "approved",
  "available",
  "completed",
  "configured",
  "connected",
  "consumed",
  "ok",
  "ready",
  "success",
  "succeeded",
])

const active = new Set([
  "active",
  "connecting",
  "discovering",
  "pending",
  "processing",
  "queued",
  "reconnecting",
  "running",
  "working",
  "start",
  "progress",
])
const warning = new Set([
  "degraded",
  "incomplete",
  "needs_action",
  "partial",
  "retrying",
  "stale",
  "unconfigured",
  "warn",
  "warning",
])
const info = new Set(["info", "information", "notice"])
const debug = new Set(["debug", "trace"])

export type SemanticStatusTone =
  "danger" | "success" | "active" | "warning" | "info" | "debug" | "neutral"

export function semanticStatusTone(status: string): SemanticStatusTone {
  const normalized = status.trim().toLowerCase()
  if (danger.has(normalized)) return "danger"
  if (success.has(normalized)) return "success"
  if (active.has(normalized)) return "active"
  if (warning.has(normalized)) return "warning"
  if (info.has(normalized)) return "info"
  if (debug.has(normalized)) return "debug"
  return "neutral"
}
