import {
  type DesktopOperationDescriptor,
  readDesktopOperationCatalog,
} from "@/native/operator"
import type {
  DesktopConnectionSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import {
  callIntegration,
  type IntegrationBinding,
} from "@/operator/integrations/model"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

export type DiagnosticsBinding = IntegrationBinding
export type DiagnosticCheck = {
  id: string
  domain: string
  state: string
  severity: string
  remediations: Array<{ id: string; operation: string }>
}
export type DiagnosticReport = {
  healthy: boolean
  warnings: number
  errors: number
  checks: DiagnosticCheck[]
}
export type ToolEntry = {
  name: string
  title: string
  description: string
  workspaceScoped: boolean
}
export type RuntimeServices = { services: string[]; pidObserved: boolean }
export type RuntimeHealth = { ok: boolean }
export type RuntimeNetworkInterface = {
  name: string
  addresses: Array<{ address: string; scope: "lan" | "network" }>
}
export type RuntimeAbout = {
  version: string
  commit: string
  runtimeRunning: boolean
  serverUptime: string
}

const safeId = (value: unknown, max = 100) =>
  typeof value === "string" &&
  value.length <= max &&
  /^[A-Za-z0-9_.:-]+$/.test(value)
    ? value
    : ""
function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Go diagnostic response")
  return value as Record<string, unknown>
}
function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid Go diagnostic flag")
  return value
}
function count(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > 20000
  )
    throw new Error("Invalid Go diagnostic count")
  return value as number
}
const states = new Set([
  "healthy",
  "degraded",
  "unavailable",
  "disabled",
  "unknown",
])
const severities = new Set(["info", "warning", "error"])
export function parseDoctor(value: unknown): DiagnosticReport {
  const raw = obj(value)
  if (!Array.isArray(raw.components) || raw.components.length > 180)
    throw new Error("Invalid Go doctor report")
  const checks = raw.components.map((part) => {
    const item = obj(part)
    const state = safeId(item.state)
    const severity = safeId(item.severity)
    if (!states.has(state) || !severities.has(severity))
      throw new Error("Invalid doctor state")
    const remediations = Array.isArray(item.remediations)
      ? item.remediations
          .slice(0, 12)
          .map((part) => {
            const remediation = obj(part)
            return {
              id: safeId(remediation.id),
              operation: safeId(remediation.operation),
            }
          })
          .filter((item) => item.id)
      : []
    const id = safeId(item.id)
    if (!id) throw new Error("Invalid doctor component")
    return { id, domain: safeId(item.domain), state, severity, remediations }
  })
  return {
    healthy: bool(raw.healthy),
    warnings: count(raw.warnings),
    errors: count(raw.errors),
    checks,
  }
}
export function parseTools(value: unknown): ToolEntry[] {
  if (!Array.isArray(value) || value.length > 350)
    throw new Error("Invalid Go tool inventory")
  return value.map((entry) => {
    const item = obj(entry)
    const name = safeId(item.name)
    if (!name) throw new Error("Invalid Go tool ID")
    return {
      name,
      title:
        typeof item.title === "string"
          ? item.title.slice(0, 90).replace(/[^\x20-\x7E]/g, "")
          : name,
      description:
        typeof item.description === "string"
          ? [...item.description.slice(0, 210)]
              .filter((character) => character.charCodeAt(0) >= 32)
              .join("")
          : "",
      workspaceScoped: Boolean(
        item.capability &&
        typeof item.capability === "object" &&
        (item.capability as Record<string, unknown>).workspace_scoped === true,
      ),
    }
  })
}
export function parseRuntimeServices(value: unknown): RuntimeServices {
  const raw = obj(value)
  if (!Array.isArray(raw.services) || raw.services.length > 160)
    throw new Error("Invalid runtime service list")
  return {
    services: raw.services.map((item) => safeId(item)).filter(Boolean),
    pidObserved: Number.isSafeInteger(raw.pid) && (raw.pid as number) > 0,
  }
}
export function parseRuntimeHealth(value: unknown): RuntimeHealth {
  return { ok: bool(obj(value).ok) }
}
export function parseRuntimeInterfaces(
  value: unknown,
): RuntimeNetworkInterface[] {
  if (!Array.isArray(value) || value.length > 128)
    throw new Error("Invalid Go network interface list")
  return value.map((entry) => {
    const item = obj(entry)
    const name = safeId(item.name)
    if (!name || !Array.isArray(item.addresses) || item.addresses.length > 64)
      throw new Error("Invalid Go network interface")
    return {
      name,
      addresses: item.addresses.map((entry) => {
        const address = obj(entry)
        const host = safeId(address.address, 64)
        const scope = address.scope
        if (!host || (scope !== "lan" && scope !== "network"))
          throw new Error("Invalid Go network address")
        return { address: host, scope }
      }),
    }
  })
}
export function parseRuntimeAbout(value: unknown): RuntimeAbout {
  const item = obj(value)
  const version = safeId(item.version, 120)
  const commit = safeId(item.commit, 120)
  if (
    !version ||
    typeof item.runtime_running !== "boolean" ||
    typeof item.server_uptime !== "string" ||
    item.server_uptime.length > 80
  )
    throw new Error("Invalid Go runtime version")
  return {
    version,
    commit,
    runtimeRunning: item.runtime_running,
    serverUptime: item.server_uptime,
  }
}
export function readRuntimeHealth(binding: DiagnosticsBinding) {
  return callIntegration(binding, "health.read").then(parseRuntimeHealth)
}
export function readRuntimeInterfaces(binding: DiagnosticsBinding) {
  return callIntegration(binding, "network.interfaces.list").then(
    parseRuntimeInterfaces,
  )
}
export function readRuntimeAbout(binding: DiagnosticsBinding) {
  return callIntegration(binding, "version.about").then(parseRuntimeAbout)
}
export function classifyRuntimeEvidence(
  target: RuntimeTargetView | null,
  connection: DesktopConnectionSnapshot,
  snapshot: RuntimeStatusSnapshot,
) {
  const diagnostics = (target?.diagnostics ?? [])
    .map((item) => safeId(item.code, 64))
    .filter(Boolean)
  const transport = !connection.control_connected
    ? "control_disconnected"
    : !connection.stream_connected
      ? "event_stream_disconnected"
      : "connected"
  const native = target?.ownership_conflict
    ? "ownership_conflict"
    : diagnostics.length
      ? "native_diagnostic"
      : "no_native_failure_observed"
  const go =
    snapshot.phase !== "ready"
      ? "status_unobserved"
      : snapshot.targetId !== target?.target_id ||
          snapshot.runId !== connection.run_id
        ? "status_binding_stale"
        : transport !== "connected"
          ? "status_transport_degraded"
          : "owner_status_current"
  const pending = (target?.readiness ?? [])
    .filter((item) => item.configured && !item.ready)
    .map((item) => safeId(item.id))
    .filter(Boolean)
  return {
    transport,
    native,
    go,
    nativeReasons: diagnostics,
    pendingPrerequisites: pending,
    ownerRevision: go === "owner_status_current" ? snapshot.revision : null,
    ownerSource: snapshot.source,
    freshness: go === "owner_status_current" ? "current" : "unverified",
  }
}
export async function readDiagnostics(binding: DiagnosticsBinding) {
  return parseDoctor(await callIntegration(binding, "doctor.read"))
}
export async function readTools(binding: DiagnosticsBinding) {
  return parseTools(await callIntegration(binding, "tools.inventory.read"))
}
export async function readServices(binding: DiagnosticsBinding) {
  return parseRuntimeServices(
    await callIntegration(binding, "runtime.service.list"),
  )
}
export async function readDiagnosticOperations(binding: DiagnosticsBinding) {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    !Number.isSafeInteger(binding.generation)
  )
    throw new Error("Bound runtime is unavailable")
  const all: DesktopOperationDescriptor[] = []
  let offset = 0
  for (let pages = 0; pages < 40; pages++) {
    const page = await readDesktopOperationCatalog(
      binding.targetId,
      offset,
      binding.generation,
      binding.runId,
    )
    if (
      page.version !== 1 ||
      !Array.isArray(page.operations) ||
      page.operations.length > 32 ||
      page.total > 1024 ||
      page.total < all.length ||
      !Number.isSafeInteger(page.total)
    )
      throw new Error("Invalid native operation catalog")
    for (const item of page.operations) {
      if (
        !safeId(item.id) ||
        typeof item.kind !== "string" ||
        typeof item.readiness?.ready !== "boolean"
      )
        throw new Error("Invalid operation descriptor")
      all.push(item)
    }
    if (!page.next_offset) {
      if (all.length !== page.total)
        throw new Error("Incomplete operation catalog")
      return all
        .filter((entry) =>
          /^(doctor|tools|runtime|update|health|logs|network)\./.test(entry.id),
        )
        .map(({ id, kind, risk, readiness, confirmation }) => ({
          id,
          kind: safeId(kind),
          risk: safeId(risk),
          confirmation: safeId(confirmation),
          ready: readiness.ready,
          unavailableReason: safeId(readiness.unavailable_reason),
        }))
    }
    if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset)
      throw new Error("Invalid operation cursor")
    offset = page.next_offset
  }
  throw new Error("Operation inventory exceeds supported bounds")
}
