import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { toast } from "sonner"

import type { ScopedPrompt } from "@/lib/api-types"
import {
  type DesktopOpenAIState,
  focusDesktopSurface,
  insertDesktopSurfacePromptText,
  invokeDesktopRuntimeOperation,
} from "@/native"

type Workspace = { id: string; path: string }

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
  const [promptWorkspaces, setPromptWorkspaces] = useState<Workspace[]>([])
  const [promptWorkspaceId, setPromptWorkspaceId] = useState("")
  const promptScopeExplicit = useRef(false)
  const [promptDefinitions, setPromptDefinitions] = useState<ScopedPrompt[]>([])
  const [promptsLoading, setPromptsLoading] = useState(true)
  const [injectingPromptName, setInjectingPromptName] = useState<string | null>(
    null
  )
  const injectionEpoch = useRef(0)

  // Prevent an async render from inserting a Prompt in another surface,
  // runtime generation, or workspace after the selection has changed.
  const currentBinding = {
    connected,
    primaryId,
    targetId,
    workspaceId: promptWorkspaceId,
    synchronized: data?.synchronized === true,
    generation: data?.connection_generation,
    runId: data?.run_id,
  }
  const bindingRef = useRef(currentBinding)
  const pendingInsertion = useRef<{
    binding: typeof currentBinding
    epoch: number
    text: string
  } | null>(null)
  const pendingInsertionTimeout = useRef<number | null>(null)
  useLayoutEffect(() => {
    bindingRef.current = currentBinding
  })

  const clearInsertionTimeout = useCallback(() => {
    if (pendingInsertionTimeout.current !== null) {
      window.clearTimeout(pendingInsertionTimeout.current)
      pendingInsertionTimeout.current = null
    }
  }, [])

  useEffect(() => () => clearInsertionTimeout(), [clearInsertionTimeout])

  const onPrimarySurfaceReady = useCallback(
    (surfaceId: string) => {
      const insertion = pendingInsertion.current
      if (!insertion || insertion.binding.primaryId !== surfaceId) return
      pendingInsertion.current = null
      clearInsertionTimeout()
      const binding = insertion.binding
      const stillBound = () => {
        const current = bindingRef.current
        return (
          insertion.epoch === injectionEpoch.current &&
          current.primaryId === binding.primaryId &&
          current.targetId === binding.targetId &&
          current.workspaceId === binding.workspaceId &&
          current.generation === binding.generation &&
          current.runId === binding.runId &&
          current.connected &&
          current.synchronized
        )
      }
      if (!stillBound()) {
        if (insertion.epoch === injectionEpoch.current) {
          setInjectingPromptName(null)
          toast.error("The active ChatGPT session or Prompt scope changed")
        }
        return
      }
      void focusDesktopSurface(surfaceId)
        .then(() => {
          if (!stillBound())
            throw new Error("The active ChatGPT session or Prompt scope changed")
          return insertDesktopSurfacePromptText(surfaceId, insertion.text)
        })
        .then((inserted) => {
          if (!inserted) throw new Error("The ChatGPT composer is not ready")
        })
        .catch((error: unknown) => {
          if (insertion.epoch === injectionEpoch.current) {
            toast.error("Cannot insert Prompt", {
              description: error instanceof Error ? error.message : String(error),
            })
          }
        })
        .finally(() => {
          if (insertion.epoch === injectionEpoch.current)
            setInjectingPromptName(null)
        })
    },
    [clearInsertionTimeout]
  )

  useEffect(() => {
    if (!connected || !data?.synchronized) return
    let cancelled = false
    async function reload() {
      try {
        const items = await invokeDesktopRuntimeOperation<Workspace[]>(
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
        // An unavailable workspace catalog must not block global Prompts.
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
    primaryWorkspaceId,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  useEffect(() => {
    if (!connected || !data?.synchronized) {
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled) {
          setPromptsLoading(false)
          setPromptDefinitions([])
        }
      })
      return () => {
        cancelled = true
      }
    }
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        setPromptsLoading(true)
        setPromptDefinitions([])
      }
    })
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
          ).catch(() => ({ skills: [] })),
        ])
        if (cancelled || !Array.isArray(items)) return
        // Skills take priority over Prompts with the same name.
        const skills = new Set(
          Array.isArray(inventory?.skills)
            ? inventory.skills.map((skill) => skill.name)
            : []
        )
        const effective = new Map<string, ScopedPrompt>()
        for (const item of items) {
          const name = item.definition?.name
          if (
            !name ||
            skills.has(name) ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) ||
            (!promptWorkspaceId && item.scope !== "global")
          )
            continue
          const current = effective.get(name)
          if (
            !current ||
            (item.scope === "workspace" && current.scope === "global")
          ) {
            effective.set(name, item)
          }
        }
        setPromptDefinitions(
          Array.from(effective.values()).sort((a, b) =>
            a.definition.name.localeCompare(b.definition.name)
          )
        )
      } catch {
        if (!cancelled) setPromptDefinitions([])
      } finally {
        if (!cancelled) setPromptsLoading(false)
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
    promptWorkspaceId,
    data?.synchronized,
    data?.connection_generation,
    data?.run_id,
    targetId,
  ])

  const selectPromptWorkspace = (value: string) => {
    if (value === promptWorkspaceId) return
    injectionEpoch.current++
    pendingInsertion.current = null
    clearInsertionTimeout()
    bindingRef.current = { ...bindingRef.current, workspaceId: value }
    promptScopeExplicit.current = true
    setInjectingPromptName(null)
    setPromptDefinitions([])
    setPromptsLoading(true)
    setPromptWorkspaceId(value)
  }

  const injectPrompt = async (name: string): Promise<boolean> => {
    const binding = bindingRef.current
    if (!binding.connected || !binding.synchronized || !binding.primaryId) {
      toast.error("Primary ChatGPT composer is not available")
      return false
    }
    if (
      injectingPromptName ||
      promptsLoading ||
      !promptDefinitions.some((prompt) => prompt.definition?.name === name)
    ) {
      return false
    }
    const epoch = ++injectionEpoch.current
    setInjectingPromptName(name)
    try {
      const result = await invokeDesktopRuntimeOperation<{
        messages: { role: string; content: { type: string; text: string } }[]
      }>(
        "prompt.get",
        { workspace_id: binding.workspaceId, name, arguments: {} },
        false,
        binding.targetId,
        binding.generation,
        binding.runId
      )
      const message = result?.messages?.[0]
      if (
        !Array.isArray(result?.messages) ||
        result.messages.length !== 1 ||
        message?.role !== "user" ||
        message?.content?.type !== "text" ||
        !message.content.text?.trim()
      ) {
        throw new Error("Only single-message text Prompts can be inserted")
      }
      const current = bindingRef.current
      if (
        epoch !== injectionEpoch.current ||
        current.primaryId !== binding.primaryId ||
        current.targetId !== binding.targetId ||
        current.workspaceId !== binding.workspaceId ||
        current.generation !== binding.generation ||
        current.runId !== binding.runId ||
        !current.synchronized
      ) {
        throw new Error("The active ChatGPT session or Prompt scope changed")
      }
      pendingInsertion.current = {
        binding,
        epoch,
        text: message.content.text,
      }
      clearInsertionTimeout()
      pendingInsertionTimeout.current = window.setTimeout(() => {
        if (pendingInsertion.current?.epoch !== epoch) return
        pendingInsertion.current = null
        pendingInsertionTimeout.current = null
        setInjectingPromptName(null)
        toast.error(`Cannot insert Prompt /${name}`, {
          description: "Primary ChatGPT WebView did not become visible again",
        })
      }, 8000)
      return true
    } catch (error) {
      if (epoch === injectionEpoch.current) {
        toast.error(`Cannot insert Prompt /${name}`, {
          description: error instanceof Error ? error.message : String(error),
        })
      }
      return false
    } finally {
      if (epoch === injectionEpoch.current && !pendingInsertion.current)
        setInjectingPromptName(null)
    }
  }

  const cancelPendingPromptInjection = () => {
    if (pendingInsertion.current) return
    injectionEpoch.current++
    setInjectingPromptName(null)
  }

  return {
    promptScopeMenuOpen,
    setPromptScopeMenuOpen,
    promptWorkspaces,
    promptWorkspaceId,
    promptDefinitions,
    promptsLoading,
    injectingPromptName,
    injectPrompt,
    onPrimarySurfaceReady,
    cancelPendingPromptInjection,
    selectPromptWorkspace,
  }
}
