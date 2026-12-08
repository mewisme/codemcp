import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { StatusSyncTarget } from "@/runtime/status-sync"

export type IntegrationId =
  | "karpathy"
  | "rtk"
  | "codegraph"
  | "typesafe"
  | "cf-tunnel"
  | "ponytail"
  | "caveman"
  | "fanout"
  | "semantic"

export type IntegrationBinding = {
  targetId: string
  generation?: number
  runId?: string
  connected: boolean
}

type Action =
  | "probe"
  | "install"
  | "install.global"
  | "enable"
  | "disable"
  | "doctor"
  | "update"
  | "remove"

type IntegrationDefinition = {
  id: IntegrationId
  name: string
  description: string
  owner: string
  status?: string
  actions: Partial<Record<Action, string>>
}

export const integrationDefinitions: IntegrationDefinition[] = [
  {
    id: "karpathy",
    name: "Karpathy Guidelines",
    owner: "Go global rules",
    description: "Global coding guidance for simplicity, surgical changes and goal-driven verification. Enabled by default.",
    actions: { enable: "config.set", disable: "config.set" },
  },
  {
    id: "rtk",
    name: "RTK",
    owner: "Go RTK manager",
    description:
      "Command rewriting executable. Enabled does not imply installed.",
    status: "integration.rtk.status",
    actions: {
      probe: "integration.rtk.probe",
      install: "integration.rtk.install",
      "install.global": "integration.rtk.install.global",
      enable: "integration.rtk.enable",
      disable: "integration.rtk.disable",
    },
  },
  {
    id: "codegraph",
    name: "CodeGraph",
    owner: "Go CodeGraph runtime",
    description:
      "Global executable only; workspace index administration remains in Workspaces.",
    status: "integration.codegraph.status",
    actions: {
      probe: "integration.codegraph.probe",
      install: "integration.codegraph.install",
      "install.global": "integration.codegraph.install.global",
      enable: "config.set",
      disable: "config.set",
    },
  },
  {
    id: "typesafe",
    name: "TypeSafe",
    owner: "Go TypeSafe provider",
    description:
      "Provider configuration, readiness and optional remote diagnostic probe.",
    status: "integration.typesafe.status",
    actions: {
      doctor: "integration.typesafe.doctor",
      probe: "integration.typesafe.probe",
      enable: "integration.typesafe.enable",
      disable: "integration.typesafe.disable",
    },
  },
  {
    id: "cf-tunnel",
    name: "Cloudflare Tunnel",
    owner: "Go embedded module",
    description:
      "In-memory Cloudflare Quick ingress or Dashboard-managed connector via the linked Go module; no executable installation.",
    status: "integration.cf.status",
    actions: {
      probe: "integration.cf.probe",
    },
  },
  {
    id: "ponytail",
    name: "Ponytail",
    owner: "Go integration configuration",
    description:
      "Ponytail v5 lean-coding guidance. Go configuration defaults are separate from each controller's runtime mode.",
    actions: {},
  },
  {
    id: "caveman",
    name: "Caveman",
    owner: "Go integration configuration",
    description:
      "Caveman v4 response guidance. Go configuration defaults are separate from each controller's runtime mode.",
    actions: {},
  },
  {
    id: "fanout",
    name: "Fanout",
    owner: "Go integration configuration",
    description:
      "Activation evidence comes from the canonical runtime owner; no install operation.",
    actions: {},
  },
  {
    id: "semantic",
    name: "Semantic diagnostics",
    owner: "Go approval explanation/TypeSafe",
    description:
      "Explanation mode and effective state are owner-reported. Configure through Runtime Settings.",
    status: "status.overview",
    actions: {},
  },
]

export type IntegrationSummary = {
  id: IntegrationId
  enabled: boolean | null
  configured: boolean | null
  phase: string
  health: string
  ready: boolean
  stale: boolean
}

export function assertIntegrationBinding(binding: IntegrationBinding) {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    !Number.isSafeInteger(binding.generation) ||
    (binding.generation ?? -1) < 0
  ) {
    throw new Error("Go runtime binding is no longer available")
  }
}

export function callIntegration<T>(
  binding: IntegrationBinding,
  operation: string,
  input: unknown = {},
  confirmed = false
): Promise<T> {
  assertIntegrationBinding(binding)
  return invokeDesktopRuntimeOperation<T>(
    operation,
    input,
    confirmed,
    binding.targetId,
    binding.generation,
    binding.runId
  )
}

export function integrationTargetID(id: IntegrationId) {
  return id === "semantic" ? "service:approval-explain" : "integration:" + id
}

export function integrationSummary(
  id: IntegrationId,
  target: StatusSyncTarget | undefined
): IntegrationSummary {
  if (
    !target ||
    target.id !== integrationTargetID(id) ||
    target.kind !== (id === "semantic" ? "service" : "integration") ||
    target.stale
  ) {
    return {
      id,
      enabled: null,
      configured: null,
      phase: "unobserved",
      health: "unknown",
      ready: false,
      stale: true,
    }
  }
  return {
    id,
    enabled: target.enabled ?? null,
    configured: target.configured ?? null,
    phase: target.phase,
    health: target.health,
    ready: target.ready === true,
    stale: false,
  }
}

export type IntegrationDetail = {
  enabled: boolean | null
  configured: boolean | null
  available: boolean | null
  installed: boolean | null
  supported: boolean | null
  state: string
  source: string
  version: string
  model: string
  timeout?: number
  extra: string[]
  cloudflare?: {
    quickURL: string
    managedURL: string
    managedID: string
    managedHost: string
  }
  ponytail?: {
    active: boolean
    defaultMode: "lite" | "full" | "ultra"
  }
  caveman?: {
    active: boolean
    defaultMode:
      "lite" | "full" | "ultra" | "wenyan-lite" | "wenyan-full" | "wenyan-ultra"
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) {
    throw new Error("Unexpected Go integration response")
  }
  return value as Record<string, unknown>
}
function textField(obj: Record<string, unknown>, key: string) {
  return typeof obj[key] === "string" ? (obj[key] as string).slice(0, 180) : ""
}
function boolField(obj: Record<string, unknown>, key: string): boolean | null {
  return typeof obj[key] === "boolean" ? (obj[key] as boolean) : null
}

function safeHTTPSURL(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return ""
  try {
    const url = new URL(value)
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !url.port
      ? url.href
      : ""
  } catch {
    return ""
  }
}

export function validateIntegrationDetail(
  id: IntegrationId,
  payload: unknown
): IntegrationDetail {
  const raw = asRecord(payload)
  const value = id === "codegraph" ? asRecord(raw.resolution) : raw
  const result: IntegrationDetail = {
    enabled: id === "cf-tunnel" ? null : boolField(raw, "enabled"),
    configured: id === "typesafe" ? boolField(raw, "api_key_configured") : null,
    available:
      id === "typesafe"
        ? null
        : id === "codegraph"
          ? boolField(value, "verified")
          : boolField(raw, "verified"),
    installed: id === "cf-tunnel" ? null : boolField(raw, "managed_installed"),
    supported: id === "cf-tunnel" ? null : boolField(raw, "managed_supported"),
    state: textField(raw, "state"),
    source: textField(value, "source"),
    version:
      id === "codegraph"
        ? textField(raw, "pinned_version")
        : textField(raw, "version"),
    model: textField(raw, "model"),
    timeout:
      typeof raw.timeout_ms === "number" && Number.isSafeInteger(raw.timeout_ms)
        ? raw.timeout_ms
        : undefined,
    extra: [],
  }
  if (id === "semantic") {
    if (
      typeof raw.semantic_approval_enabled !== "boolean" ||
      typeof raw.semantic_approval_effective !== "boolean"
    ) {
      throw new Error("Invalid Go semantic diagnostics")
    }
    result.enabled = raw.semantic_approval_enabled
    result.available = raw.semantic_approval_effective
    result.state = raw.semantic_approval_effective
      ? "effective"
      : "not effective"
  } else if (id === "typesafe") {
    if (
      result.enabled === null ||
      result.configured === null ||
      !result.state
    ) {
      throw new Error("Invalid Go TypeSafe status")
    }
    result.available = result.state === "ready"
  } else if (id === "cf-tunnel") {
    if (
      result.available === null ||
      (result.source !== "linked" && result.source !== "unavailable")
    ) {
      throw new Error("Invalid Go Cloudflare linked module status")
    }
    const host = textField(raw, "cloudflare_managed_host")
    result.cloudflare = {
      quickURL: safeHTTPSURL(raw.cloudflare_quick_url),
      managedURL: safeHTTPSURL(raw.cloudflare_managed_url),
      managedID: textField(raw, "cloudflare_managed_id"),
      managedHost:
        host && !/[/:@?#\\\s]/.test(host) && safeHTTPSURL(`https://${host}`)
          ? host
          : "",
    }
  } else if (id === "rtk" || id === "codegraph") {
    if (
      result.enabled === null ||
      result.available === null ||
      result.installed === null ||
      result.supported === null
    ) {
      throw new Error("Invalid Go integration executable status")
    }
  }
  return result
}

export function isManagedIntegration(id: IntegrationId) {
  return (
    id === "karpathy" ||
    id === "rtk" ||
    id === "codegraph" ||
    id === "typesafe" ||
    id === "cf-tunnel"
  )
}

export function allowedActions(
  id: IntegrationId,
  detail: IntegrationDetail | null
): Action[] {
  if (!detail) return []
  if (id === "karpathy") return ["enable", "disable"]
  if (id === "rtk" || id === "typesafe") {
    return [
      "probe",
      "enable",
      "disable",
      ...(id === "rtk"
        ? (["install", "install.global"] as Action[])
        : (["doctor"] as Action[])),
    ]
  }
  if (id === "codegraph")
    return ["probe", "install", "install.global", "enable", "disable"]
  if (id === "cf-tunnel") return ["probe"]
  return []
}

export async function readIntegration(
  binding: IntegrationBinding,
  id: IntegrationId
) {
  if (id === "karpathy") {
    const setting = asRecord(await callIntegration<unknown>(binding, "config.get", { key: "integrations.karpathy.enabled" }))
    const value = textField(setting, "Value")
    if (value !== "true" && value !== "false") throw new Error("Invalid Go Karpathy configuration")
    return {
      enabled: value === "true", configured: true, available: true,
      installed: true, supported: true, state: value === "true" ? "enabled" : "disabled",
      source: "Go configuration", version: "", model: "", extra: [],
    } satisfies IntegrationDetail
  }
  if (id === "caveman") {
    const [activeSetting, modeSetting] = await Promise.all([
      callIntegration<unknown>(binding, "config.get", {
        key: "integrations.caveman.active",
      }),
      callIntegration<unknown>(binding, "config.get", {
        key: "integrations.caveman.mode",
      }),
    ])
    const active = asRecord(activeSetting).Value
    const mode = asRecord(modeSetting).Value
    if (
      (active !== "true" && active !== "false") ||
      typeof mode !== "string" ||
      ![
        "lite",
        "full",
        "ultra",
        "wenyan-lite",
        "wenyan-full",
        "wenyan-ultra",
      ].includes(mode)
    ) {
      throw new Error("Invalid Go Caveman default configuration")
    }
    return {
      enabled: null,
      configured: null,
      available: null,
      installed: null,
      supported: null,
      state: "",
      source: "",
      version: "",
      model: "",
      extra: [],
      caveman: {
        active: active === "true",
        defaultMode: mode as NonNullable<
          IntegrationDetail["caveman"]
        >["defaultMode"],
      },
    } satisfies IntegrationDetail
  }
  if (id === "ponytail") {
    const [activeSetting, modeSetting] = await Promise.all([
      callIntegration<unknown>(binding, "config.get", {
        key: "integrations.ponytail.active",
      }),
      callIntegration<unknown>(binding, "config.get", {
        key: "integrations.ponytail.mode",
      }),
    ])
    const active = asRecord(activeSetting).Value
    const mode = asRecord(modeSetting).Value
    if (
      (active !== "true" && active !== "false") ||
      (mode !== "lite" && mode !== "full" && mode !== "ultra")
    ) {
      throw new Error("Invalid Go Ponytail default configuration")
    }
    return {
      enabled: null,
      configured: null,
      available: null,
      installed: null,
      supported: null,
      state: "",
      source: "",
      version: "",
      model: "",
      extra: [],
      ponytail: { active: active === "true", defaultMode: mode },
    } satisfies IntegrationDetail
  }
  const definition = integrationDefinitions.find((item) => item.id === id)
  if (!definition?.status)
    throw new Error("Integration is available only through passive Go status")
  const raw = await callIntegration<unknown>(binding, definition.status)
  return validateIntegrationDetail(id, raw)
}

export async function runIntegrationAction(
  binding: IntegrationBinding,
  id: IntegrationId,
  action: Action
): Promise<
  IntegrationDetail | { outcome: string; detail: IntegrationDetail | null }
> {
  const definition = integrationDefinitions.find((item) => item.id === id)
  const operation = definition?.actions[action]
  if (!operation || !isManagedIntegration(id))
    throw new Error("Unsupported integration action")
  if ((id === "codegraph" || id === "karpathy") && (action === "enable" || action === "disable")) {
    const key = id === "karpathy" ? "integrations.karpathy.enabled" : "integrations.codegraph.enabled"
    const setting = asRecord(
      await callIntegration<unknown>(binding, "config.get", { key })
    )
    const expected = textField(setting, "Value")
    if (expected !== "true" && expected !== "false") {
      throw new Error(
        "Go did not provide an editable CodeGraph configuration state"
      )
    }
    await callIntegration(
      binding,
      "config.set",
      {
        action: "set",
        key,
        value: String(action === "enable"),
        expected_value: expected,
        check_expected: true,
      },
      true
    )
    return readIntegration(binding, id)
  }
  const payload = await callIntegration<unknown>(
    binding,
    operation,
    action === "doctor" ? { probe: false } : {},
    !["probe", "install.global", "doctor"].includes(action)
  )
  const raw = asRecord(payload)
  const detailed =
    action === "doctor" ||
    action === "probe" ||
    action === "install" ||
    action === "update" ||
    action === "install.global" ||
    action === "remove"
      ? raw.status
      : raw
  const detail = detailed ? validateIntegrationDetail(id, detailed) : null
  if (action === "doctor") {
    if (!Array.isArray(raw.checks) || raw.checks.length > 20) {
      throw new Error("Invalid Go TypeSafe doctor result")
    }
    return {
      outcome: raw.checks.every((item) => !!item && item.ok === true)
        ? "All local checks passed"
        : "Review local diagnostics",
      detail,
    }
  }
  if (action === "install.global") {
    if (typeof raw.available !== "boolean")
      throw new Error("Invalid Go global resolution")
    return {
      outcome: raw.available
        ? "PATH executable found and verified by Go; nothing was installed"
        : "No PATH executable found; nothing was installed",
      detail,
    }
  }
  if (action === "install") {
    if (
      (id !== "rtk" && id !== "codegraph") ||
      (raw.installed !== true && raw.already_installed !== true) ||
      detail?.installed !== true ||
      detail.available !== true
    ) {
      throw new Error(
        "Go did not verify the managed executable after installation"
      )
    }
    return {
      outcome: "Managed executable installed and verified by Go",
      detail,
    }
  }
  if (action === "remove" && typeof raw.removed !== "boolean") {
    throw new Error("Invalid Go Cloudflare removal receipt")
  }
  return { outcome: action + " returned by Go", detail }
}
