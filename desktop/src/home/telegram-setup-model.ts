import { invoke } from "@tauri-apps/api/core"

export type TelegramSetupBinding = {
  targetId: string
  generation?: number
  runId?: string
  connected: boolean
}

export type TelegramSetupResult = {
  token: {
    configured: boolean
    masked?: string
    runtime_sync_pending?: boolean
  }
  enabled: boolean
  authorized_users: number[]
}

export const maxTelegramTokenBytes = 8192

export function telegramBindingReady(binding: TelegramSetupBinding) {
  return Boolean(
    binding.connected &&
    binding.targetId &&
    binding.runId &&
    Number.isSafeInteger(binding.generation) &&
    (binding.generation ?? -1) >= 0
  )
}

/** Returns the positive Telegram user ID, or null when the text is not one. */
export function parseTelegramUserId(text: string) {
  const trimmed = text.trim()
  if (!/^[0-9]{1,15}$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

export function validateTelegramToken(token: string) {
  return (
    token.trim().length > 0 &&
    new TextEncoder().encode(token).length <= maxTelegramTokenBytes
  )
}

function validateResult(value: unknown): TelegramSetupResult {
  const result = value as Partial<TelegramSetupResult> | null
  if (
    !result ||
    typeof result !== "object" ||
    !result.token ||
    typeof result.token.configured !== "boolean" ||
    (result.token.masked !== undefined &&
      typeof result.token.masked !== "string") ||
    typeof result.enabled !== "boolean" ||
    !Array.isArray(result.authorized_users) ||
    result.authorized_users.length > 1000 ||
    result.authorized_users.some((id) => !Number.isSafeInteger(id) || id <= 0)
  )
    throw new Error("Go returned an invalid Telegram setup result")
  return result as TelegramSetupResult
}

/**
 * Sends the bot token through the protected native command only. The token is
 * never placed in a generic runtime invocation, store or log, and the result
 * carries only masked/configured metadata.
 */
export async function setupTelegram(
  binding: TelegramSetupBinding,
  token: string,
  userId: number
) {
  if (!telegramBindingReady(binding))
    throw new Error("Current Go runtime session is unavailable")
  if (!validateTelegramToken(token))
    throw new Error(
      "Telegram bot token is empty or exceeds the supported limit"
    )
  if (!Number.isSafeInteger(userId) || userId <= 0)
    throw new Error("Telegram authorized user ID must be positive")
  const result = await invoke<unknown>("desktop_telegram_setup", {
    token,
    user_id: userId,
    expected_target_id: binding.targetId,
    expected_generation: binding.generation,
    expected_run_id: binding.runId,
  })
  return validateResult(result)
}
