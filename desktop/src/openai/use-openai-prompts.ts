import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import type { ScopedPrompt } from "@/lib/api-types"
import {
  applyDesktopSurfaceSlashPrompt,
  type DesktopOpenAIState,
  invokeDesktopRuntimeOperation,
  setDesktopSurfaceSlashPrompts,
  takeDesktopSurfaceSlashPrompt,
} from "@/native"

export function useOpenAIPrompts({
  connected,
  primaryId,
  primaryWorkspaceId,
  data,
  targetId,
}: {
  connected: boolean
  primaryId?: string
  primaryWorkspaceId?: string
  data: DesktopOpenAIState | null
  targetId: string
}) {
  const [promptScopeMenuOpen, setPromptScopeMenuOpen] = useState(false)
  const [promptWorkspaces, setPromptWorkspaces] = useState<
    { id: string; path: string }[]
  >([])
  const [promptWorkspaceId, setPromptWorkspaceId] = useState("")
  const promptScopeExplicit = useRef(false)
  const [promptDefinitions, setPromptDefinitions] = useState<ScopedPrompt[]>([])
  // The primary composer receives only an exact allowlist of saved Prompt
  // names. The workspace override is selected explicitly in the header;
  // empty workspace ID means global-only, never a guessed workspace.
  useEffect(() => {
    if (!connected || !primaryId || !data?.synchronized) return
    let cancelled = false
    async function reload() {
      try {
        const items = await invokeDesktopRuntimeOperation<
          { id: string; path: string }[]
        >(
          "workspace.list",
          {},
          false,
          targetId,
          data?.connection_generation,
          data?.run_id
        )
        if (cancelled || !Array.isArray(items)) return
        const available = items.filter((item) => item.id && item.path)
        setPromptWorkspaces(available)
        setPromptWorkspaceId((current) => {
          if (promptScopeExplicit.current) {
            return !current || available.some((item) => item.id === current)
              ? current
              : ""
          }
          if (current && available.some((item) => item.id === current))
            return current
          const bound = primaryWorkspaceId
          if (bound && available.some((item) => item.id === bound)) return bound
          return available.length === 1 ? available[0].id : ""
        })
      } catch {
        // Optional autocomplete does not interrupt native ChatGPT input.
      }
    }
    void reload()
    const interval = window.setInterval(() => void reload(), 30000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [
    connected,
    primaryId,
    primaryWorkspaceId,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  useEffect(() => {
    if (!connected || !primaryId || !data?.synchronized) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) setPromptDefinitions([])
    })
    // Clear the prior workspace allowlist before changing scope.
    void setDesktopSurfaceSlashPrompts(primaryId, []).catch(() => {})
    async function reload() {
      try {
        const [items, inventory] = await Promise.all([
          invokeDesktopRuntimeOperation<ScopedPrompt[]>(
            "prompt.list",
            { workspace_id: promptWorkspaceId },
            false,
            targetId,
            data?.connection_generation,
            data?.run_id
          ),
          invokeDesktopRuntimeOperation<{ skills: { name: string }[] }>(
            "skill.inventory.list",
            {
              scope: promptWorkspaceId
                ? { workspace_id: promptWorkspaceId }
                : { global: true },
            },
            false,
            targetId,
            data?.connection_generation,
            data?.run_id
          ),
        ])
        if (
          cancelled ||
          !Array.isArray(items) ||
          !Array.isArray(inventory?.skills)
        )
          return
        // Built-in directives > Skills > workspace Prompts > global Prompts.
        const skills = new Set(inventory.skills.map((skill) => skill.name))
        const eligible = items.filter(
          (item) => !skills.has(item.definition?.name)
        )
        const names = Array.from(
          new Set(
            eligible
              .map((item) => item.definition?.name)
              .filter(
                (name): name is string =>
                  typeof name === "string" &&
                  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
              )
          )
        ).slice(0, 128)
        if (!primaryId || cancelled) return
        await setDesktopSurfaceSlashPrompts(primaryId, names)
        if (!cancelled) setPromptDefinitions(eligible)
      } catch {
        if (!cancelled) setPromptDefinitions([])
      }
    }
    void reload()
    const interval = window.setInterval(() => void reload(), 30000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      void setDesktopSurfaceSlashPrompts(primaryId, []).catch(() => {})
    }
  }, [
    connected,
    primaryId,
    promptWorkspaceId,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  useEffect(() => {
    if (!connected || !primaryId || !data?.synchronized) return
    let cancelled = false
    let pending = false
    const interval = window.setInterval(async () => {
      if (cancelled || pending) return
      pending = true
      let name = ""
      try {
        name = (await takeDesktopSurfaceSlashPrompt(primaryId)) ?? ""
        if (!name || cancelled) return
        // Never expand a stale name from a different workspace or native
        // built-in directive. The Go runtime remains the template renderer.
        if (!promptDefinitions.some((item) => item.definition?.name === name)) {
          await applyDesktopSurfaceSlashPrompt(primaryId, name, "")
          return
        }
        const result = await invokeDesktopRuntimeOperation<{
          messages: { role: string; content: { type: string; text: string } }[]
        }>(
          "prompt.get",
          {
            workspace_id: promptWorkspaceId,
            name,
            arguments: {},
          },
          false,
          targetId,
          data?.connection_generation,
          data?.run_id
        )
        const messages = result?.messages
        if (
          !Array.isArray(messages) ||
          messages.length !== 1 ||
          messages[0]?.role !== "user" ||
          messages[0]?.content?.type !== "text" ||
          !messages[0]?.content?.text?.trim()
        ) {
          throw new Error(
            "Only single-message text Prompts can expand in ChatGPT"
          )
        }
        if (cancelled) return
        const applied = await applyDesktopSurfaceSlashPrompt(
          primaryId,
          name,
          messages[0].content.text
        )
        if (!applied)
          toast.error("Composer changed before the Prompt could expand")
      } catch (error) {
        if (name && !cancelled) {
          await applyDesktopSurfaceSlashPrompt(primaryId, name, "").catch(
            () => {}
          )
          toast.error(`Cannot expand /${name}`, {
            description: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        pending = false
      }
    }, 350)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [
    connected,
    primaryId,
    promptWorkspaceId,
    promptDefinitions,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  const selectPromptWorkspace = (value: string) => {
    promptScopeExplicit.current = true
    setPromptWorkspaceId(value)
  }
  return {
    promptScopeMenuOpen,
    setPromptScopeMenuOpen,
    promptWorkspaces,
    promptWorkspaceId,
    promptDefinitions,
    selectPromptWorkspace,
  }
}
