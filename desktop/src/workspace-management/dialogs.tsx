import { Check, LoaderCircle, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { Workspace } from "@/lib/runtime-domain"

import type { WorkspaceContainer } from "./client"
import type { DangerAction, EditorAction } from "./model"

export function OperationDialog({
  action,
  onClose,
  onApply,
  busy,
  selected,
  container,
}: {
  action: EditorAction | null
  onClose: () => void
  onApply: (action: EditorAction, value: string) => Promise<void>
  busy: boolean
  selected: Workspace | null
  container: WorkspaceContainer | null
}) {
  const [value, setValue] = useState("")
  useEffect(() => {
    // Keep the editor independent of list refreshes and initialize from the
    // current resource only when opening a different form.
    queueMicrotask(() => {
      setValue(
        action === "relocate"
          ? (selected?.path ?? "")
          : action === "container-rename"
            ? (container?.name ?? "")
            : ""
      )
    })
  }, [action, selected?.path, container?.name])
  const labels: Record<EditorAction, [string, string, string]> = {
    register: [
      "Register workspace",
      "Project directory on the selected Go runtime",
      "Workspace path",
    ],
    relocate: [
      "Relocate workspace",
      "Rebind the registered root after a move or rename.",
      "New workspace path",
    ],
    "access-add": [
      "Allow directory",
      "Grant access to an additional filesystem root.",
      "Directory path",
    ],
    "container-create": [
      "Create container",
      "Group related workspaces into a named container.",
      "Container name",
    ],
    "container-rename": [
      "Rename container",
      "Update this container's display name.",
      "Container name",
    ],
  }
  const [title, description, label] = labels[action ?? "register"]
  return (
    <Dialog
      open={action !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (action && value.trim() && !busy)
              void onApply(action, value.trim())
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="workspace-edit-value">{label}</FieldLabel>
              <Input
                id="workspace-edit-value"
                aria-label={label}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder={
                  action === "register" ||
                  action === "relocate" ||
                  action === "access-add"
                    ? "/home/user/projects/my-project"
                    : "Engineering"
                }
                autoFocus
                required
                disabled={busy}
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !value.trim()}>
              {busy ? <LoaderCircle className="animate-spin" /> : <Check />}
              {title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DangerDialog({
  action,
  id,
  busy,
  onClose,
  onApply,
}: {
  action: DangerAction | null
  id: string
  busy: boolean
  onClose: () => void
  onApply: (action: DangerAction) => Promise<void>
}) {
  const [typed, setTyped] = useState("")
  const [copied, setCopied] = useState(false)
  const [copyTooltipOpen, setCopyTooltipOpen] = useState(false)
  const purge = action === "purge"
  useEffect(() => {
    queueMicrotask(() => {
      setTyped("")
      setCopied(false)
      setCopyTooltipOpen(false)
    })
  }, [action, id])
  return (
    <AlertDialog
      open={action !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {purge
              ? "Purge workspace state"
              : action === "unregister"
                ? "Unregister workspace"
                : "Delete container"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {purge
              ? "Purge permanently removes CodeMCP's local workspace state. Project files are not deleted. This cannot be undone."
              : action === "unregister"
                ? "Remove the workspace registration without deleting project files."
                : "Remove this container grouping. Its registered workspaces are preserved."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {purge ? (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="workspace-confirm-id">
                Type{" "}
                <TooltipProvider>
                  <Tooltip
                    open={copyTooltipOpen}
                    onOpenChange={setCopyTooltipOpen}
                  >
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="cursor-copy rounded-sm font-mono underline decoration-dotted underline-offset-4 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                        aria-label={`Copy workspace ID ${id}`}
                        onClick={() => {
                          void navigator.clipboard
                            ?.writeText(id)
                            .then(() => {
                              setCopied(true)
                              setCopyTooltipOpen(true)
                            })
                            .catch(() => setCopied(false))
                        }}
                      >
                        {id}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {copied ? "Copied to clipboard" : "Click to copy"}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>{" "}
                to confirm
              </FieldLabel>
              <Input
                id="workspace-confirm-id"
                aria-label="Confirm workspace ID"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                disabled={busy}
              />
            </Field>
          </FieldGroup>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={busy || (purge && typed !== id)}
            onClick={() => {
              if (action) void onApply(action)
            }}
          >
            {busy ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
            {purge
              ? "Purge local state"
              : action === "unregister"
                ? "Unregister"
                : "Delete container"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
