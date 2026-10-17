import {
  callIntegration,
  type IntegrationBinding,
} from "@/operator/integrations/model"

export type RuntimeSecurityBinding = IntegrationBinding
export type MCPAuthStatus = {
  enabled: boolean
  configured: boolean
  legacyBearer: boolean
  unauthenticatedLoopback: boolean
  cleartextHTTP: boolean
}
export type NotificationEvidence = {
  stopped: boolean
  providers: Array<{ id: string; enabled: boolean; health: string }>
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Go security response")
  }
  return value as Record<string, unknown>
}
function bool(r: Record<string, unknown>, key: string) {
  if (typeof r[key] !== "boolean") throw new Error("Invalid Go security flag")
  return r[key] as boolean
}
export function validateAuthStatus(value: unknown): MCPAuthStatus {
  const r = record(value)
  return {
    enabled: bool(r, "mcp_enabled"),
    configured: bool(r, "mcp_configured"),
    legacyBearer: bool(r, "mcp_legacy_bearer"),
    unauthenticatedLoopback: bool(r, "unauthenticated_loopback"),
    cleartextHTTP: bool(r, "cleartext_http"),
  }
}
export function validateNotificationStatus(
  value: unknown
): NotificationEvidence {
  const r = record(value)
  const items = r.providers
  if (!Array.isArray(items) || items.length > 40) {
    throw new Error("Invalid Go notification providers")
  }
  return {
    stopped: bool(r, "stopped"),
    providers: items.map((entry) => {
      const p = record(entry)
      if (
        typeof p.provider !== "string" ||
        typeof p.enabled !== "boolean" ||
        typeof p.health !== "string" ||
        p.provider.length > 80 ||
        p.health.length > 48
      ) {
        throw new Error("Invalid notification provider")
      }
      return { id: p.provider, enabled: p.enabled, health: p.health }
    }),
  }
}
export async function readSecurity(binding: RuntimeSecurityBinding) {
  return validateAuthStatus(await callIntegration(binding, "auth.status"))
}
export async function readNotifications(binding: RuntimeSecurityBinding) {
  return validateNotificationStatus(
    await callIntegration(binding, "notification.status")
  )
}
export async function changeMCPAuth(
  binding: RuntimeSecurityBinding,
  enabled: boolean
) {
  return validateAuthStatus(
    await callIntegration(
      binding,
      enabled ? "auth.mcp.enable" : "auth.mcp.disable",
      {},
      true
    )
  )
}
export async function verifyConfiguration(binding: RuntimeSecurityBinding) {
  const result = record(await callIntegration(binding, "config.verify"))
  return {
    format:
      typeof result.format === "string"
        ? result.format.slice(0, 50)
        : typeof result.Format === "string"
          ? result.Format.slice(0, 50)
          : "Unknown",
    files:
      Number.isSafeInteger(result.files) && Number(result.files) >= 0
        ? (result.files as number)
        : Number.isSafeInteger(result.Files)
          ? (result.Files as number)
          : null,
  }
}
export async function exportConfiguration(binding: RuntimeSecurityBinding) {
  const value = record(
    await callIntegration(binding, "config.export", {}, true)
  )
  const data = value.Data
  if (
    typeof data !== "string" ||
    data.length > 12_000_000 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  ) {
    throw new Error("Invalid Go configuration bundle")
  }
  const content = atob(data)
  const parsed = record(JSON.parse(content))
  if (parsed.secret_policy !== "excluded" || !Array.isArray(parsed.files)) {
    throw new Error(
      "Configuration export does not declare managed secret exclusion"
    )
  }
  return content
}
export async function migrateSecrets(
  binding: RuntimeSecurityBinding,
  mode: "legacy" | "envelopes"
) {
  const operation =
    mode === "legacy" ? "config.migrate" : "config.migrate.secrets"
  const result = record(await callIntegration(binding, operation, {}, true))
  if (mode === "legacy" && result.migrated !== true)
    throw new Error("Go migration was not confirmed")
  if (
    mode === "envelopes" &&
    (!Number.isSafeInteger(result.migrated_files) ||
      (result.migrated_files as number) < 0)
  )
    throw new Error("Invalid migration result")
  return mode === "legacy"
    ? "Legacy credentials migrated"
    : `Migrated ${result.migrated_files} secret envelopes`
}
