import {
  callIntegration,
  type IntegrationBinding,
  validateIntegrationDetail,
} from "@/operator/integrations/model"

import {
  projectConfigSnapshot,
  type RuntimeConfigSetting,
} from "./runtime-config-safe-read"

export type TransportID = "http" | "cloudflare" | "openai"
export type TransportSnapshot = {
  settings: Record<TransportID, RuntimeConfigSetting[] | null>
  cloudflare: {
    linked: boolean
    quickURL: string
    managedURL: string
    managedID: string
    managedHost: string
  } | null
  openai: { enabled: boolean; configured: boolean; connected: boolean } | null
}

function openaiStatus(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const result = value as Record<string, unknown>
  if (
    typeof result.Enabled !== "boolean" ||
    typeof result.Configured !== "boolean" ||
    typeof result.Connected !== "boolean"
  )
    return null
  return {
    enabled: result.Enabled,
    configured: result.Configured,
    connected: result.Connected,
  }
}

export async function readTransportSnapshot(
  binding: IntegrationBinding
): Promise<TransportSnapshot> {
  const [settingsResult, cloudflareResult, openaiResult] =
    await Promise.allSettled([
      callIntegration(binding, "config.snapshot.read"),
      callIntegration(binding, "integration.cf.status"),
      callIntegration(binding, "tunnel.status"),
    ])
  const settings: TransportSnapshot["settings"] = {
    http: null,
    cloudflare: null,
    openai: null,
  }
  if (settingsResult.status === "fulfilled") {
    const projected = projectConfigSnapshot(settingsResult.value)
    for (const transport of ["http", "cloudflare", "openai"] as const) {
      settings[transport] = projected.filter((setting) =>
        setting.key.startsWith(`transports.${transport}.`)
      )
    }
  }
  let cloudflare: TransportSnapshot["cloudflare"] = null
  if (cloudflareResult.status === "fulfilled") {
    const detail = validateIntegrationDetail(
      "cf-tunnel",
      cloudflareResult.value
    )
    cloudflare = {
      linked: detail.available === true,
      quickURL: detail.cloudflare?.quickURL ?? "",
      managedURL: detail.cloudflare?.managedURL ?? "",
      managedID: detail.cloudflare?.managedID ?? "",
      managedHost: detail.cloudflare?.managedHost ?? "",
    }
  }
  return {
    settings,
    cloudflare,
    openai:
      openaiResult.status === "fulfilled"
        ? openaiStatus(openaiResult.value)
        : null,
  }
}
