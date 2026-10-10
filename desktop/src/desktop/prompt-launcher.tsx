import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { invokeDesktopRuntimeOperation } from "./native"
import type { ScopedPrompt } from "@/lib/api"

type Workspace = { id: string; path: string }
type RenderedPrompt = {
  messages: { role: string; content: { type: string; text: string } }[]
}

export function DesktopPromptLauncher({
  open,
  onOpenChange,
  targetId,
  initialName,
  generation,
  runId,
  onStarted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  targetId: string
  initialName?: string
  generation?: number
  runId?: string
  onStarted?: () => void
}) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [workspaceId, setWorkspaceId] = useState("")
  const [prompts, setPrompts] = useState<ScopedPrompt[]>([])
  const [promptsWorkspaceId, setPromptsWorkspaceId] = useState("")
  const [command, setCommand] = useState(initialName ? `/${initialName}` : "")
  const [argumentsByName, setArgumentsByName] = useState<
    Record<string, string>
  >({})
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void invokeDesktopRuntimeOperation<Workspace[]>(
      "workspace.list",
      {},
      false,
      targetId,
      generation,
      runId
    )
      .then((items) => {
        if (cancelled) return
        const available = Array.isArray(items)
          ? items.filter((item) => item.id && item.path)
          : []
        setWorkspaces(available)
        setWorkspaceId((current) =>
          available.some((item) => item.id === current)
            ? current
            : available.length === 1
              ? available[0].id
              : ""
        )
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, targetId, generation, runId])

  useEffect(() => {
    if (!open || !workspaceId) return
    let cancelled = false
    void invokeDesktopRuntimeOperation<ScopedPrompt[]>(
      "prompt.list",
      { workspace_id: workspaceId },
      false,
      targetId,
      generation,
      runId
    )
      .then((items) => {
        if (!cancelled) {
          setPrompts(Array.isArray(items) ? items : [])
          setPromptsWorkspaceId(workspaceId)
          setError("")
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, workspaceId, targetId, generation, runId])

  // Do not fuzzy-match or treat slash tokens in arbitrary prose as commands.
  const name = /^\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(command.trim())
    ? command.trim().slice(1)
    : ""
  const availablePrompts = promptsWorkspaceId === workspaceId ? prompts : []
  const chosen = availablePrompts.find((item) => item.definition.name === name)

  function changeOpen(next: boolean) {
    if (busy) return
    if (!next) {
      setCommand("")
      setArgumentsByName({})
      setError("")
    }
    onOpenChange(next)
  }

  async function run() {
    if (!chosen || !workspaceId || busy || loading) return
    const definition = chosen.definition
    for (const arg of definition.arguments ?? []) {
      if (arg.required && !argumentsByName[arg.name]?.trim()) {
        setError(`Missing required argument: ${arg.name}`)
        return
      }
    }
    setBusy(true)
    setError("")
    try {
      // Go owns canonical template rendering; never expand stored Prompt text
      // in untrusted renderer JavaScript or flatten multi-role conversations.
      const result = await invokeDesktopRuntimeOperation<RenderedPrompt>(
        "prompt.get",
        { workspace_id: workspaceId, name, arguments: argumentsByName },
        false,
        targetId,
        generation,
        runId
      )
      const messages = result?.messages
      if (
        !Array.isArray(messages) ||
        messages.length !== 1 ||
        messages[0]?.role !== "user" ||
        messages[0]?.content?.type !== "text" ||
        !messages[0]?.content?.text?.trim()
      ) {
        throw new Error("Execution requires exactly one user Prompt message")
      }
      await invokeDesktopRuntimeOperation(
        "managed-agent.spawn",
        { workspace_id: workspaceId, prompt: messages[0].content.text },
        false,
        targetId,
        generation,
        runId
      )
      onOpenChange(false)
      onStarted?.()
      toast.success(`Prompt /${name} started`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Run a Prompt</DialogTitle>
          <DialogDescription>
            Select a workspace and enter an exact slash Prompt name. The
            workflow runs in a managed agent with normal approvals.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <label className="grid gap-1.5 text-sm">
            Workspace
            <NativeSelect
              className="w-full"
              aria-label="Prompt workspace"
              value={workspaceId}
              disabled={busy || (loading && workspaces.length === 0)}
              onChange={(event) => {
                setWorkspaceId(event.target.value)
                setCommand("")
                setArgumentsByName({})
                setLoading(true)
                setError("")
              }}
            >
              <NativeSelectOption value="">
                Choose a workspace
              </NativeSelectOption>
              {workspaces.map((item) => (
                <NativeSelectOption key={item.id} value={item.id}>
                  {item.id} · {item.path}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="grid gap-1.5 text-sm">
            Slash Prompt
            <Input
              aria-label="Slash Prompt"
              placeholder="/commit"
              value={command}
              onChange={(event) => {
                setCommand(event.target.value)
                setArgumentsByName({})
              }}
              disabled={!workspaceId || busy}
            />
          </label>
          {workspaceId && availablePrompts.length > 0 && (
            <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
              {availablePrompts.map((item) => (
                <Button
                  key={item.definition.name}
                  size="xs"
                  variant={
                    item.definition.name === name ? "secondary" : "outline"
                  }
                  disabled={busy}
                  onClick={() => {
                    setCommand(`/${item.definition.name}`)
                    setArgumentsByName({})
                  }}
                >
                  /{item.definition.name}
                </Button>
              ))}
            </div>
          )}
          {chosen?.definition.arguments?.map((argument) => (
            <label key={argument.name} className="grid gap-1.5 text-sm">
              {argument.name}
              {argument.required ? " *" : ""}
              <Input
                aria-label={`Argument ${argument.name}`}
                value={argumentsByName[argument.name] ?? ""}
                placeholder={argument.description || argument.name}
                disabled={busy}
                onChange={(event) =>
                  setArgumentsByName((previous) => ({
                    ...previous,
                    [argument.name]: event.target.value,
                  }))
                }
              />
            </label>
          ))}
          {command.trim() && !chosen && !loading && (
            <p className="text-xs text-muted-foreground">
              No exact Prompt matches this workspace.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => changeOpen(false)}
          >
            Cancel
          </Button>
          <Button
            disabled={!chosen || !workspaceId || loading || busy}
            onClick={() => void run()}
          >
            {busy ? "Starting…" : "Run Prompt"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
