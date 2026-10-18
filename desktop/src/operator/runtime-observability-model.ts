import {
  callIntegration,
  type IntegrationBinding,
} from "@/operator/integrations/model"
import type { StatusSyncTarget } from "@/runtime/status-sync"

export type ObservabilityBinding = IntegrationBinding
export type TelemetrySnapshot = {
  effective: boolean
  persisted: boolean
  source: string
  environmentOverride: boolean
  endpointAvailable: boolean
  identityPresent: boolean
}
export type TelegramSnapshot = {
  enabled: boolean
  configured: boolean
  running: boolean
  healthy: boolean
  topicsEnabled: boolean
  topicsSupported: boolean
  topicsEffective: boolean
  topicStoreHealthy: boolean
  topicsRepairing: boolean
  miniAppEnabled: boolean
  miniAppAvailable: boolean
  miniAppEffective: boolean
}
export type NotificationPrerequisites = {
  approvalReady: boolean
  completionReady: boolean
}
export type ProviderEvidence = {
  name: string
  enabled: boolean
  registered: boolean
  available: boolean
  health: string
  lastStatus: string | null
}
export type NotificationsSnapshot = {
  stopped: boolean
  providers: ProviderEvidence[]
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Go status response")
  return value as Record<string, unknown>
}
function flag(item: Record<string, unknown>, key: string) {
  if (typeof item[key] !== "boolean")
    throw new Error("Missing Go status flag: " + key)
  return item[key] as boolean
}
function safeText(value: unknown, max = 48) {
  if (
    typeof value !== "string" ||
    value.length > max ||
    !/^[a-z0-9_.:-]*$/i.test(value)
  )
    return ""
  return value
}
export function parseTelemetry(value: unknown): TelemetrySnapshot {
  const r = object(value)
  return {
    effective: flag(r, "effective_enabled"),
    persisted: flag(r, "persisted_enabled"),
    source: safeText(r.source) || "unknown",
    environmentOverride: flag(r, "environment_override"),
    endpointAvailable: flag(r, "endpoint_available"),
    identityPresent: flag(r, "identity_present"),
  }
}
export type TelemetryDetails = TelemetrySnapshot & {
  product: string
}
export function parseTelemetryDetails(value: unknown): TelemetryDetails {
  const raw = object(value)
  return {
    ...parseTelemetry(value),
    product: safeText(raw.product, 80),
  }
}
export async function readTelemetryDetails(binding: ObservabilityBinding) {
  return parseTelemetryDetails(await callIntegration(binding, "telemetry.show"))
}
export function parseRuntimeOverview(value: unknown) {
  const r = object(value)
  const telegram: TelegramSnapshot = {
    enabled: flag(r, "telegram_enabled"),
    configured: flag(r, "telegram_configured"),
    running: flag(r, "telegram_running"),
    healthy: flag(r, "telegram_healthy"),
    topicsEnabled: flag(r, "telegram_topics_enabled"),
    topicsSupported: flag(r, "telegram_topics_supported"),
    topicsEffective: flag(r, "telegram_topics_effective"),
    topicStoreHealthy: flag(r, "telegram_topics_store_healthy"),
    topicsRepairing: flag(r, "telegram_topics_repairing"),
    miniAppEnabled: flag(r, "logs_mini_app_enabled"),
    miniAppAvailable: flag(r, "logs_mini_app_available"),
    miniAppEffective: flag(r, "logs_mini_app_effective"),
  }
  const notifications: NotificationPrerequisites = {
    approvalReady: flag(r, "approval_notifications_ready"),
    completionReady: flag(r, "completion_notifications_ready"),
  }
  return { telegram, notifications }
}
export function parseNotifications(value: unknown): NotificationsSnapshot {
  const r = object(value)
  const providers = r.providers
  if (!Array.isArray(providers) || providers.length > 40)
    throw new Error("Invalid Go notification providers")
  return {
    stopped: flag(r, "stopped"),
    providers: providers.map((value) => {
      const p = object(value)
      const name = safeText(p.provider, 80)
      const health = safeText(p.health, 32)
      if (!name || !health) throw new Error("Invalid Go notification provider")
      return {
        name,
        enabled: flag(p, "enabled"),
        registered: flag(p, "registered"),
        available: flag(p, "available"),
        health,
        lastStatus: safeText(p.last_status) || null,
      }
    }),
  }
}
export async function readObservability(binding: ObservabilityBinding) {
  const values = await Promise.allSettled([
    callIntegration(binding, "telemetry.status"),
    callIntegration(binding, "notification.status"),
    callIntegration(binding, "status.overview"),
  ])
  const result: {
    telemetry: TelemetrySnapshot | null
    notifications: NotificationsSnapshot | null
    overview: ReturnType<typeof parseRuntimeOverview> | null
    errors: string[]
  } = { telemetry: null, notifications: null, overview: null, errors: [] }
  const categories = ["telemetry", "notifications", "telegram"] as const
  for (let i = 0; i < values.length; i++) {
    const value = values[i]
    try {
      if (value.status === "rejected")
        throw new Error("Go operation unavailable")
      if (i === 0) result.telemetry = parseTelemetry(value.value)
      if (i === 1) result.notifications = parseNotifications(value.value)
      if (i === 2) result.overview = parseRuntimeOverview(value.value)
    } catch {
      result.errors.push(categories[i])
    }
  }
  return result
}
export async function changeTelemetry(
  binding: ObservabilityBinding,
  enabled: boolean,
) {
  const changed = parseTelemetry(
    await callIntegration(
      binding,
      enabled ? "telemetry.enable" : "telemetry.disable",
      {},
      true,
    ),
  )
  if (changed.persisted !== enabled)
    throw new Error("Go telemetry mutation did not persist requested preference")
  const readback = parseTelemetry(
    await callIntegration(binding, "telemetry.status"),
  )
  if (readback.persisted !== enabled)
    throw new Error("Go telemetry readback did not confirm requested preference")
  return readback
}
export type ObservedSignal = {
  state:
    | "ready"
    | "disabled"
    | "failed"
    | "pending"
    | "unsupported"
    | "stale"
    | "unobserved"
  reason: string
  current: boolean
}
export function signal(target: StatusSyncTarget | undefined): ObservedSignal {
  if (!target)
    return { state: "unobserved", reason: "not_observed", current: false }
  if (target.stale) return { state: "stale", reason: "stale", current: false }
  if (target.enabled === false || target.health === "disabled")
    return {
      state: "disabled",
      reason: target.reason_code || "disabled",
      current: true,
    }
  if (target.phase === "unsupported")
    return {
      state: "unsupported",
      reason: target.reason_code || "unsupported",
      current: true,
    }
  if (target.phase === "failed" || target.health === "unhealthy")
    return {
      state: "failed",
      reason: target.reason_code || "failure",
      current: true,
    }
  if (target.ready && target.phase === "ready" && target.health === "healthy")
    return { state: "ready", reason: "ready", current: true }
  if (target.phase === "unknown" && target.health === "unknown")
    return {
      state: "unobserved",
      reason: target.reason_code || "not_observed",
      current: true,
    }
  return {
    state: "pending",
    reason: target.reason_code || "not_ready",
    current: true,
  }
}
