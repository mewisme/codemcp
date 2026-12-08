import { Plus } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"

import { DesktopPageActionButton } from "../../shell/page-header-actions"
import { spawnOperatorAgent } from "../client"

export function AgentSpawn({
  active,
  targetId,
  generation,
  runId,
  workspaceId,
  onCreated,
  open: controlledOpen,
  onOpenChange,
}: {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  active: boolean
  targetId?: string
  generation?: number
  runId?: string
  workspaceId?: string
  onCreated: () => void
}) {
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const setOpen = (next: boolean) => {
    setInternalOpen(next)
    onOpenChange?.(next)
  }
  const [workspace, setWorkspace] = useState(workspaceId ?? "")
  const [prompt, setPrompt] = useState("")
  const [backend, setBackend] = useState("")
  const [model, setModel] = useState("")
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  useEffect(() => {
    const generationRef = epoch
    ++generationRef.current
    queueMicrotask(() => {
      setInternalOpen(false)
      setWorkspace(workspaceId ?? "")
      setPrompt("")
      setBusy(false)
    })
    return () => {
      ++generationRef.current
    }
  }, [targetId, generation, runId, workspaceId, active])
  const valid =
    active &&
    !!targetId &&
    !!runId &&
    Number.isSafeInteger(generation) &&
    workspace.trim().length > 0 &&
    prompt.trim().length > 0 &&
    new TextEncoder().encode(prompt).length <= 65536
  const submit = async () => {
    if (!valid || busy || !targetId) return
    const current = epoch.current
    setBusy(true)
    try {
      const created = await spawnOperatorAgent(
        targetId,
        { workspaceId: workspace, prompt, backend, model },
        { generation, runId }
      )
      if (epoch.current !== current) return
      setOpen(false)
      setPrompt("")
      onCreated()
      toast.message(`Managed agent ${created.id} requested`, {
        description:
          "Go owns scheduling, retries and terminal completion. Inspect agent status for results.",
      })
    } catch (cause) {
      if (epoch.current === current)
        toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (epoch.current === current) setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) setOpen(next)
      }}
    >
      <DialogTrigger asChild>
        <DesktopPageActionButton
          size="sm"
          variant="outline"
          aria-label="Spawn agent"
          title="Spawn agent"
          disabled={!active || !runId || !Number.isSafeInteger(generation)}
        >
          <Plus />
          <span data-desktop-action-label>Spawn agent</span>
        </DesktopPageActionButton>
      </DialogTrigger>
      <DialogContent className="flex h-[min(38rem,90dvh)] min-w-0 flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>Spawn managed agent</DialogTitle>
          <DialogDescription>
            Starts work in registered Go workspace. Runtime permissions,
            concurrency and retries remain Go-owned.
          </DialogDescription>
        </DialogHeader>
        <ScrollArea className="min-h-0 w-full flex-1">
          <div className="flex min-w-0 flex-col gap-3 px-1 py-1">
            <label className="flex flex-col gap-1 text-xs">
              Workspace ID
              <Input
                aria-label="Agent workspace ID"
                value={workspace}
                disabled={busy || !!workspaceId}
                onChange={(event) => setWorkspace(event.target.value)}
                placeholder="ws_…"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Prompt
              <Textarea
                aria-label="Agent prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                disabled={busy}
                rows={5}
                placeholder="Describe the task…"
              />
            </label>
            <p className="text-xs text-muted-foreground">
              {new TextEncoder().encode(prompt).length} / 65536 bytes
            </p>
            <label className="flex flex-col gap-1 text-xs">
              Backend (optional)
              <Input
                aria-label="Agent backend"
                value={backend}
                onChange={(event) => setBackend(event.target.value)}
                disabled={busy}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Model (optional)
              <Input
                aria-label="Agent model"
                value={model}
                onChange={(event) => setModel(event.target.value)}
                disabled={busy}
              />
            </label>
          </div>
        </ScrollArea>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button disabled={!valid || busy} onClick={() => void submit()}>
            {busy ? "Submitting…" : "Confirm spawn"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
