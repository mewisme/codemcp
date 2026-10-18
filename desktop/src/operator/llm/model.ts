import { invoke } from "@tauri-apps/api/core"

import type {
  LLMModelCatalog,
  LLMProvider,
  LLMProviderConfig,
  LLMStatus,
} from "@/lib/api-types"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

export type LLMBinding = {
  targetId: string
  generation?: number
  runId?: string
  connected: boolean
}
export type LLMForm = {
  id: string
  name: string
  protocol: string
  base_url: string
  model: string
  auth_mode: string
  discovery: string
}
export const emptyLLMForm: LLMForm = {
  id: "",
  name: "",
  protocol: "openai",
  base_url: "",
  model: "",
  auth_mode: "bearer",
  discovery: "openai-models",
}

export function requireLLMBinding(binding: LLMBinding) {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    binding.generation === undefined
  )
    throw new Error("Current Go runtime session is unavailable")
}

export function llmInvoke<T>(
  binding: LLMBinding,
  operation: string,
  input: unknown = {},
  confirmed = false
) {
  requireLLMBinding(binding)
  return invokeDesktopRuntimeOperation<T>(
    operation,
    input,
    confirmed,
    binding.targetId,
    binding.generation,
    binding.runId
  )
}

export function validateLLMStatus(value: LLMStatus): LLMStatus {
  if (
    !value ||
    !Array.isArray(value.providers) ||
    value.providers.length > 512 ||
    typeof value.active_provider !== "string" ||
    value.providers.some(
      (item) =>
        !item ||
        typeof item.id !== "string" ||
        !item.credential ||
        typeof item.credential.configured !== "boolean"
    )
  ) {
    throw new Error("Invalid Go LLM provider inventory")
  }
  return value
}

export function validateLLMProvider(
  value: LLMProvider,
  id?: string
): LLMProvider {
  if (
    !value ||
    typeof value.id !== "string" ||
    !value.id ||
    (id !== undefined && value.id !== id) ||
    typeof value.name !== "string" ||
    typeof value.protocol !== "string" ||
    typeof value.base_url !== "string" ||
    typeof value.auth_mode !== "string" ||
    typeof value.discovery !== "string" ||
    typeof value.core !== "boolean" ||
    typeof value.selected !== "boolean" ||
    typeof value.configured !== "boolean" ||
    typeof value.readiness !== "string" ||
    !value.credential ||
    value.credential.provider_id !== value.id ||
    typeof value.credential.configured !== "boolean" ||
    typeof value.credential.preview !== "string"
  )
    throw new Error("Invalid Go LLM provider detail")
  return value
}

export function validateLLMProviderList(value: LLMProvider[]): LLMProvider[] {
  if (!Array.isArray(value) || value.length > 512)
    throw new Error("Invalid Go LLM provider list")
  const ids = new Set<string>()
  for (const provider of value) {
    validateLLMProvider(provider)
    if (ids.has(provider.id)) throw new Error("Duplicate Go LLM provider")
    ids.add(provider.id)
  }
  return value
}

export async function readLLMProviders(
  binding: LLMBinding
): Promise<LLMProvider[]> {
  return validateLLMProviderList(
    await llmInvoke<LLMProvider[]>(binding, "llm.provider.list")
  )
}

export async function readLLMProvider(
  binding: LLMBinding,
  id: string
): Promise<LLMProvider> {
  if (!id.trim()) throw new Error("LLM provider ID is required")
  return validateLLMProvider(
    await llmInvoke<LLMProvider>(binding, "llm.provider.get", { id }),
    id
  )
}

export function formFromProvider(provider: LLMProvider): LLMForm {
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    base_url: provider.base_url,
    model: provider.model ?? "",
    auth_mode: provider.auth_mode,
    discovery: provider.discovery,
  }
}

export function providerConfig(form: LLMForm): LLMProviderConfig {
  if (!form.id.trim() || !form.name.trim() || !form.base_url.trim())
    throw new Error("Provider ID, name and base URL are required")
  if (!["openai", "anthropic"].includes(form.protocol))
    throw new Error("Unsupported conventional LLM protocol")
  return {
    name: form.name.trim(),
    protocol: form.protocol,
    base_url: form.base_url.trim(),
    model: form.model.trim(),
    auth_mode: form.auth_mode,
    discovery: form.discovery,
  }
}

export async function saveProvider(
  binding: LLMBinding,
  form: LLMForm,
  mode: "add" | "configure"
) {
  const config = providerConfig(form)
  return llmInvoke<LLMProvider>(
    binding,
    mode === "add" ? "llm.provider.add" : "llm.provider.configure",
    { id: form.id.trim(), config }
  )
}

export function setProviderModel(
  binding: LLMBinding,
  id: string,
  model: string
) {
  return llmInvoke<LLMProvider>(binding, "llm.provider.configure", {
    id,
    model,
  })
}

export function llmModels(
  binding: LLMBinding,
  id: string,
  query: {
    search?: string
    offset?: number
    limit?: number
    refresh?: boolean
    check_access?: boolean
  }
) {
  return llmInvoke<LLMModelCatalog>(binding, "llm.provider.models", {
    id,
    query,
  })
}

export function validateLLMModels(value: LLMModelCatalog, id: string) {
  if (
    !value ||
    value.provider_id !== id ||
    !Array.isArray(value.models) ||
    value.models.length > 500 ||
    typeof value.matched !== "number" ||
    typeof value.has_more !== "boolean"
  )
    throw new Error("Invalid Go LLM model catalog")
  return value
}

export function setLLMCredential(
  binding: LLMBinding,
  id: string,
  credential: string
) {
  requireLLMBinding(binding)
  if (!id.trim() || !credential.trim() || credential.length > 8192)
    throw new Error("LLM credential is empty or exceeds the supported limit")
  return invoke<{ provider_id: string; configured: boolean; preview: string }>(
    "desktop_llm_credential_set",
    {
      provider_id: id,
      credential,
      expected_target_id: binding.targetId,
      expected_generation: binding.generation,
      expected_run_id: binding.runId,
    }
  )
}
