import { invoke } from "@tauri-apps/api/core"

import type { RuntimeTargetState } from "./runtime"

/**
 * Typed wrappers for shell-only native commands that handle secrets or
 * one-time credentials. Generated credentials are delivered to the system
 * clipboard by the native process; these wrappers only ever see receipts and
 * reject any reply that carries credential material.
 */
export type ProtectedBinding = Readonly<{
  targetId: string
  generation: number
  runId: string
}>

export const REINITIALIZE_CONFIRMATION = "REINITIALIZE CONFIGURATION"
export const DELETE_CONFIGURATION_CONFIRMATION = "DELETE CONFIGURATION"
export const MCP_TOKEN_REVEAL_COMMAND =
  "cm config reveal transports.http.mcp.auth.token"

export type DeliveryError = "clipboard_unavailable" | "stale_session"

export type McpRotationReceipt = {
  rotated: true
  token_delivered: boolean
  status: Record<string, boolean> | null
  delivery_error?: DeliveryError
}

export type ConfigMutationChange = {
  key: string
  value?: string
  unset?: boolean
}

export type ConfigMutationInput = {
  operation: "config.set" | "config.patch"
  action?: "set" | "unset" | "rotate" | "verify"
  key?: string
  value?: string
  changes?: ConfigMutationChange[]
  expected_revision?: number
}

export type ConfigMutationSetting = {
  key: string
  label: string
  kind: string
  value: string
  secret: boolean
  configured: boolean
}

export type ConfigMutationReceipt = {
  operation: string
  action: string
  settings: ConfigMutationSetting[]
  revision?: number
  runtime_reloaded: boolean
  runtime_sync_pending: boolean
  secret_delivered: boolean
  delivery_error?: DeliveryError
}

export type ConfigInitializationReceipt = {
  target_id: string
  configured: true
  state: RuntimeTargetState
  runtime_sync_pending: boolean
  token_delivered: boolean
  delivery_error?: DeliveryError
}

export type ConfigResetReceipt = {
  target_id: string
  configured: false
  state: "missing"
}

function record(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(message)
  return value as Record<string, unknown>
}

function requireBinding(binding: ProtectedBinding) {
  if (
    !binding.targetId ||
    binding.targetId.trim() !== binding.targetId ||
    !Number.isSafeInteger(binding.generation) ||
    binding.generation < 0 ||
    !binding.runId ||
    binding.runId.trim() !== binding.runId
  )
    throw new Error("Desktop runtime session is not bound")
}

function deliveryError(value: unknown): DeliveryError | undefined {
  if (value === undefined || value === null) return undefined
  if (value === "clipboard_unavailable" || value === "stale_session")
    return value
  throw new Error("Native returned an unknown delivery error")
}

function rejectCredentialFields(value: Record<string, unknown>) {
  for (const key of ["token", "mcp_token", "generated_secret", "secret"]) {
    if (key in value)
      throw new Error("Native reply contained credential material")
  }
}

export function validateMcpRotationReceipt(value: unknown): McpRotationReceipt {
  const reply = record(value, "Invalid MCP rotation receipt")
  rejectCredentialFields(reply)
  if (reply.rotated !== true || typeof reply.token_delivered !== "boolean")
    throw new Error("Invalid MCP rotation receipt")
  const error = deliveryError(reply.delivery_error)
  if (reply.token_delivered && error)
    throw new Error("Invalid MCP rotation receipt")
  let status: Record<string, boolean> | null = null
  if (reply.status !== null && reply.status !== undefined) {
    const raw = record(reply.status, "Invalid MCP rotation status")
    status = {}
    for (const [key, entry] of Object.entries(raw)) {
      if (typeof entry !== "boolean")
        throw new Error("Invalid MCP rotation status")
      status[key] = entry
    }
  }
  return {
    rotated: true,
    token_delivered: reply.token_delivered,
    status,
    ...(error ? { delivery_error: error } : {}),
  }
}

export function validateConfigMutationReceipt(
  value: unknown
): ConfigMutationReceipt {
  const reply = record(value, "Invalid configuration mutation receipt")
  rejectCredentialFields(reply)
  if (
    typeof reply.operation !== "string" ||
    typeof reply.action !== "string" ||
    !Array.isArray(reply.settings) ||
    reply.settings.length > 64 ||
    typeof reply.runtime_reloaded !== "boolean" ||
    typeof reply.runtime_sync_pending !== "boolean" ||
    typeof reply.secret_delivered !== "boolean" ||
    (reply.revision !== undefined &&
      (!Number.isSafeInteger(reply.revision) || (reply.revision as number) < 0))
  )
    throw new Error("Invalid configuration mutation receipt")
  const settings = reply.settings.map((entry) => {
    const item = record(entry, "Invalid configuration mutation setting")
    if (
      typeof item.key !== "string" ||
      typeof item.label !== "string" ||
      typeof item.kind !== "string" ||
      typeof item.value !== "string" ||
      typeof item.secret !== "boolean" ||
      typeof item.configured !== "boolean" ||
      (item.secret && item.value !== "<redacted>")
    )
      throw new Error("Unsafe configuration mutation setting")
    return {
      key: item.key,
      label: item.label,
      kind: item.kind,
      value: item.value,
      secret: item.secret,
      configured: item.configured,
    }
  })
  const error = deliveryError(reply.delivery_error)
  return {
    operation: reply.operation,
    action: reply.action,
    settings,
    ...(reply.revision !== undefined
      ? { revision: reply.revision as number }
      : {}),
    runtime_reloaded: reply.runtime_reloaded,
    runtime_sync_pending: reply.runtime_sync_pending,
    secret_delivered: reply.secret_delivered,
    ...(error ? { delivery_error: error } : {}),
  }
}

export function validateConfigInitializationReceipt(
  value: unknown,
  targetId: string
): ConfigInitializationReceipt {
  const reply = record(value, "Invalid configuration initialization receipt")
  rejectCredentialFields(reply)
  if (
    reply.target_id !== targetId ||
    reply.configured !== true ||
    typeof reply.state !== "string" ||
    typeof reply.runtime_sync_pending !== "boolean" ||
    typeof reply.token_delivered !== "boolean"
  )
    throw new Error("Invalid configuration initialization receipt")
  const error = deliveryError(reply.delivery_error)
  return {
    target_id: targetId,
    configured: true,
    state: reply.state as RuntimeTargetState,
    runtime_sync_pending: reply.runtime_sync_pending,
    token_delivered: reply.token_delivered,
    ...(error ? { delivery_error: error } : {}),
  }
}

export function validateConfigResetReceipt(
  value: unknown,
  targetId: string
): ConfigResetReceipt {
  const reply = record(value, "Invalid configuration reset receipt")
  if (
    reply.target_id !== targetId ||
    reply.configured !== false ||
    reply.state !== "missing"
  )
    throw new Error("Configuration reset was not verified by the runtime")
  return { target_id: targetId, configured: false, state: "missing" }
}

/** Rotates the MCP token. The new token is copied natively, never returned. */
export async function rotateMcpToken(
  binding: ProtectedBinding,
  confirmed: boolean
) {
  requireBinding(binding)
  if (!confirmed) throw new Error("MCP token rotation requires confirmation")
  return validateMcpRotationReceipt(
    await invoke("desktop_auth_mcp_rotate", {
      confirmed: true,
      expected_target_id: binding.targetId,
      expected_generation: binding.generation,
      expected_run_id: binding.runId,
    })
  )
}

export async function mutateRuntimeConfig(
  binding: ProtectedBinding,
  input: ConfigMutationInput
) {
  requireBinding(binding)
  if (input.operation === "config.set" && !input.key?.trim())
    throw new Error("A configuration key is required")
  if (input.operation === "config.patch" && !input.changes?.length)
    throw new Error("At least one configuration change is required")
  return validateConfigMutationReceipt(
    await invoke("desktop_config_mutate", {
      input,
      confirmed: true,
      expected_target_id: binding.targetId,
      expected_generation: binding.generation,
      expected_run_id: binding.runId,
    })
  )
}

export type NativeTargetBinding = Readonly<{
  targetId: string
  generation: number
  state: RuntimeTargetState
  runId?: string
}>

export async function initializeRuntimeConfig(
  binding: NativeTargetBinding,
  options: { force: boolean; confirmation?: string }
) {
  if (options.force && options.confirmation !== REINITIALIZE_CONFIRMATION)
    throw new Error(`Type ${REINITIALIZE_CONFIRMATION} to confirm`)
  return validateConfigInitializationReceipt(
    await invoke("desktop_runtime_config_initialize", {
      target_id: binding.targetId,
      expected_generation: binding.generation,
      expected_state: binding.state,
      expected_run_id: binding.runId,
      force: options.force,
      confirmed: true,
      confirmation: options.force ? options.confirmation : undefined,
    }),
    binding.targetId
  )
}

export async function resetRuntimeConfig(
  binding: NativeTargetBinding,
  confirmation: string
) {
  if (confirmation !== DELETE_CONFIGURATION_CONFIRMATION)
    throw new Error(`Type ${DELETE_CONFIGURATION_CONFIRMATION} to confirm`)
  return validateConfigResetReceipt(
    await invoke("desktop_runtime_config_reset", {
      target_id: binding.targetId,
      expected_generation: binding.generation,
      expected_state: binding.state,
      expected_run_id: binding.runId,
      confirmation,
    }),
    binding.targetId
  )
}
