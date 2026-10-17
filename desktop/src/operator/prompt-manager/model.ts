import type { PromptDefinition, ScopedPrompt } from "@/lib/api-types"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

export type PromptBinding = {
  targetId: string
  generation?: number
  runId?: string
  connected: boolean
}
export type PromptScope = "global" | "workspace"

export function requirePromptBinding(binding: PromptBinding) {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    binding.generation === undefined
  )
    throw new Error("Runtime binding is unavailable")
}

function invoke<T>(
  binding: PromptBinding,
  operation: string,
  input: unknown,
  confirmed = false
) {
  requirePromptBinding(binding)
  return invokeDesktopRuntimeOperation<T>(
    operation,
    input,
    confirmed,
    binding.targetId,
    binding.generation,
    binding.runId
  )
}

function parsePrompts(value: unknown): ScopedPrompt[] {
  if (!Array.isArray(value) || value.length > 2000)
    throw new Error("Invalid Prompt inventory")
  return value.map((entry) => {
    if (
      !entry ||
      (entry.scope !== "global" && entry.scope !== "workspace") ||
      !entry.definition ||
      typeof entry.definition.name !== "string" ||
      !Array.isArray(entry.definition.messages)
    )
      throw new Error("Invalid Prompt definition")
    return entry as ScopedPrompt
  })
}

export function promptRows(
  global: ScopedPrompt[],
  effective: ScopedPrompt[],
  workspaceId: string
) {
  const globals = new Map(global.map((item) => [item.definition.name, item]))
  return effective.map((item) => ({
    ...item,
    inherited: Boolean(workspaceId && item.scope === "global"),
    overrides: item.scope === "workspace" && globals.has(item.definition.name),
    source: item.scope === "workspace" ? workspaceId : "Global",
  }))
}

export async function loadPrompts(binding: PromptBinding, workspaceId: string) {
  const [global, effective] = await Promise.all([
    invoke<unknown>(binding, "prompt.list", { workspace_id: "" }),
    workspaceId
      ? invoke<unknown>(binding, "prompt.list", { workspace_id: workspaceId })
      : Promise.resolve(null),
  ])
  const globals = parsePrompts(global)
  const entries = effective == null ? globals : parsePrompts(effective)
  return promptRows(globals, entries, workspaceId)
}

export function getPrompt(
  binding: PromptBinding,
  workspaceId: string,
  name: string,
  args?: Record<string, string>
) {
  return invoke<unknown>(binding, "prompt.get", {
    workspace_id: workspaceId,
    name,
    ...(args === undefined ? {} : { arguments: args }),
  })
}

export function promptMessages(value: unknown) {
  const obj = value as {
    messages?: { role: string; content: { type: string; text: string } }[]
  } | null
  if (
    !obj ||
    !Array.isArray(obj.messages) ||
    obj.messages.length > 64 ||
    obj.messages.some(
      (message) =>
        !message ||
        !["user", "assistant"].includes(message.role) ||
        message.content?.type !== "text" ||
        typeof message.content.text !== "string"
    )
  ) {
    throw new Error("Go returned invalid rendered Prompt messages")
  }
  return obj.messages
}

export function injectablePromptText(value: unknown) {
  const messages = promptMessages(value)
  if (
    messages.length !== 1 ||
    messages[0].role !== "user" ||
    !messages[0].content.text.trim()
  ) {
    throw new Error("Only a single nonempty user text message can be injected")
  }
  if (messages[0].content.text.length > 65536)
    throw new Error("Prompt exceeds native draft insertion limit")
  return messages[0].content.text
}

export function savePrompt(
  binding: PromptBinding,
  scope: PromptScope,
  workspaceId: string,
  mode: "create" | "update",
  definition: PromptDefinition
) {
  if (scope === "workspace" && !workspaceId)
    throw new Error("Select a workspace")
  if (scope === "global" && workspaceId)
    throw new Error("Global Prompts cannot select a workspace")
  return invoke<ScopedPrompt>(
    binding,
    mode === "create" ? "prompt.create" : "prompt.update",
    {
      scope,
      workspace_id: workspaceId,
      definition,
    }
  )
}

export function removePrompt(
  binding: PromptBinding,
  scope: PromptScope,
  workspaceId: string,
  name: string
) {
  if (scope === "workspace" && !workspaceId)
    throw new Error("Select a workspace")
  if (scope === "global" && workspaceId)
    throw new Error("Global Prompts cannot select a workspace")
  return invoke<{ deleted: boolean }>(
    binding,
    "prompt.delete",
    {
      scope,
      workspace_id: workspaceId,
      name,
    },
    true
  )
}

export function parseArgumentLines(raw: string) {
  const rows = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  if (rows.length > 32) throw new Error("At most 32 arguments are supported")
  const names = new Set<string>()
  return rows.map((line) => {
    const [name, flag, ...description] = line.split("|").map((s) => s.trim())
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || names.has(name))
      throw new Error("Invalid or duplicate argument name: " + name)
    if (flag && flag !== "required" && flag !== "optional")
      throw new Error("Argument flag must be required or optional")
    names.add(name)
    return {
      name,
      description: description.join(" | "),
      required: flag === "required",
    }
  })
}

export function definitionFromForm(input: {
  name: string
  description: string
  text: string
  argumentsText: string
}): PromptDefinition {
  const name = input.name.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || name.length > 128)
    throw new Error(
      "Prompt name must use letters, digits, dots, underscores or hyphens"
    )
  if (!input.text.trim()) throw new Error("Prompt content is required")
  return {
    version: 1,
    name,
    description: input.description,
    arguments: parseArgumentLines(input.argumentsText),
    messages: [{ role: "user", content: { type: "text", text: input.text } }],
  }
}
