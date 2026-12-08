import { Plus, RefreshCw, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { OperatorDataTable } from "@/components/display/operator-data-table"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import type { PromptDefinition, ScopedPrompt } from "@/lib/api-types"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

import {
  definitionFromForm,
  getPrompt,
  injectablePromptText,
  loadPrompts,
  type PromptBinding,
  promptMessages,
  type PromptScope,
  removePrompt,
  savePrompt,
} from "./model"

type PromptRow = ScopedPrompt & {
  inherited: boolean
  overrides: boolean
  source: string
}
type Workspace = { id: string; path: string }
type FormFields = {
  name: string
  description: string
  text: string
  argumentsText: string
}

const emptyForm: FormFields = {
  name: "",
  description: "",
  text: "",
  argumentsText: "",
}
const errorText = (value: unknown) =>
  value instanceof Error ? value.message : String(value)
const formFromDefinition = (definition: PromptDefinition): FormFields => ({
  name: definition.name,
  description: definition.description ?? "",
  text:
    definition.messages.length === 1 && definition.messages[0].role === "user"
      ? definition.messages[0].content.text
      : "",
  argumentsText: (definition.arguments ?? [])
    .map((arg) =>
      [
        arg.name,
        arg.required ? "required" : "optional",
        arg.description ?? "",
      ].join(" | ")
    )
    .join("\n"),
})

export function DesktopPromptManager({ binding }: { binding: PromptBinding }) {
  const [workspaceId, setWorkspaceId] = useState("")
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [rows, setRows] = useState<PromptRow[]>([])
  const [selectedName, setSelectedName] = useState("")
  const [newPrompt, setNewPrompt] = useState(false)
  const [form, setForm] = useState<FormFields>(emptyForm)
  const [args, setArgs] = useState<Record<string, string>>({})
  const [preview, setPreview] = useState("")
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)
  const selectionEpoch = useRef(0)
  const selected =
    rows.find((row) => row.definition.name === selectedName) ?? null
  const editable = newPrompt || selected !== null
  const mode: "create" | "update" =
    newPrompt || selected?.inherited ? "create" : "update"
  const scope: PromptScope = workspaceId ? "workspace" : "global"
  const { targetId, generation, runId, connected } = binding
  const loadBinding = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )

  const refresh = useCallback(() => setRevision((current) => current + 1), [])
  useEffect(() => {
    const current = ++epoch.current
    const epochRef = epoch
    if (!connected || !targetId || !runId || generation === undefined) {
      queueMicrotask(() => {
        if (epoch.current === current) {
          setRows([])
          setWorkspaces([])
          setSelectedName("")
          setError("Connect to a runtime to manage Prompts")
        }
      })
      return
    }
    queueMicrotask(() => {
      if (epoch.current === current) setLoading(true)
    })
    void Promise.all([
      loadPrompts(loadBinding, workspaceId),
      invokeDesktopRuntimeOperation<Workspace[]>(
        "workspace.list",
        {},
        false,
        targetId,
        generation,
        runId
      ),
    ])
      .then(([prompts, available]) => {
        if (epoch.current !== current) return
        setRows(prompts)
        setWorkspaces(
          Array.isArray(available)
            ? available.filter((item) => item.id && item.path)
            : []
        )
        setError("")
      })
      .catch((cause) => {
        if (epoch.current === current) {
          setRows([])
          setError(errorText(cause))
        }
      })
      .finally(() => {
        if (epoch.current === current) setLoading(false)
      })
    return () => {
      epochRef.current++
    }
  }, [
    loadBinding,
    workspaceId,
    revision,
    connected,
    targetId,
    generation,
    runId,
  ])

  const select = (row: PromptRow) => {
    selectionEpoch.current++
    setNewPrompt(false)
    setSelectedName(row.definition.name)
    setForm(formFromDefinition(row.definition))
    setArgs({})
    setPreview("")
    setMessage("")
    setError("")
  }
  const chooseWorkspace = (id: string) => {
    selectionEpoch.current++
    setWorkspaceId(id)
    setSelectedName("")
    setNewPrompt(false)
    setPreview("")
    setForm(emptyForm)
    setArgs({})
  }
  const add = () => {
    selectionEpoch.current++
    setNewPrompt(true)
    setSelectedName("")
    setForm(emptyForm)
    setArgs({})
    setPreview("")
    setError("")
    setMessage("")
  }
  const canEditMessages =
    !selected ||
    (selected.definition.messages.length === 1 &&
      selected.definition.messages[0].role === "user" &&
      selected.definition.messages[0].content.type === "text")
  const write = async () => {
    if (!editable || busy) return
    const current = epoch.current
    const selection = selectionEpoch.current
    setBusy(true)
    setError("")
    setMessage("")
    try {
      if (!canEditMessages)
        throw new Error(
          "Multi-message Prompt editing requires a full message editor; this form only supports single-user text. No existing messages were changed."
        )
      const definition = definitionFromForm(form)
      if (
        !newPrompt &&
        selected &&
        definition.name !== selected.definition.name
      )
        throw new Error("Prompt rename requires creating a new Prompt")
      await savePrompt(binding, scope, workspaceId, mode, definition)
      if (current !== epoch.current || selection !== selectionEpoch.current)
        return
      setNewPrompt(false)
      setSelectedName(definition.name)
      setMessage(
        selected?.inherited
          ? "Workspace override created; global source preserved"
          : "Prompt saved by Go"
      )
      refresh()
    } catch (cause) {
      if (current === epoch.current && selection === selectionEpoch.current)
        setError(errorText(cause))
    } finally {
      if (current === epoch.current) setBusy(false)
    }
  }
  const inspect = async () => {
    if (!selected || busy) return
    const current = epoch.current
    const selection = selectionEpoch.current
    setBusy(true)
    setError("")
    setPreview("")
    try {
      const rendered = await getPrompt(
        binding,
        workspaceId,
        selected.definition.name,
        args
      )
      const messages = promptMessages(rendered)
      if (current !== epoch.current || selection !== selectionEpoch.current)
        return
      setPreview(
        messages
          .map((item) => item.role.toUpperCase() + ": " + item.content.text)
          .join("\n\n")
      )
      try {
        injectablePromptText(rendered)
        setMessage("Single user text · eligible for Primary draft insertion")
      } catch {
        setMessage("Preview only · not eligible for single-text injection")
      }
    } catch (cause) {
      if (current === epoch.current && selection === selectionEpoch.current)
        setError(errorText(cause))
    } finally {
      if (current === epoch.current) setBusy(false)
    }
  }
  const destroy = async () => {
    if (!selected || selected.inherited || busy) return
    const current = epoch.current
    const selection = selectionEpoch.current
    setConfirmDelete(false)
    setBusy(true)
    setError("")
    try {
      await removePrompt(binding, scope, workspaceId, selected.definition.name)
      if (current !== epoch.current || selection !== selectionEpoch.current)
        return
      setSelectedName("")
      setNewPrompt(false)
      setForm(emptyForm)
      setPreview("")
      setMessage(
        "Selected scope definition removed; any inherited global Prompt remains"
      )
      refresh()
    } catch (cause) {
      if (current === epoch.current && selection === selectionEpoch.current)
        setError(errorText(cause))
    } finally {
      if (current === epoch.current) setBusy(false)
    }
  }
  const promptArguments = useMemo(
    () => selected?.definition.arguments ?? [],
    [selected]
  )
  return (
    <section
      aria-label="Prompt Manager"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold">Prompt Manager</h2>
          <p className="text-xs text-muted-foreground">
            Go-owned definitions · global/workspace provenance · render before
            using
          </p>
        </div>
        <Select
          value={workspaceId || "global"}
          onValueChange={(value) =>
            chooseWorkspace(value === "global" ? "" : value)
          }
        >
          <SelectTrigger
            aria-label="Prompt manager workspace scope"
            className="max-w-full sm:w-64"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="global">Global Prompts</SelectItem>
            {workspaces.map((item) => (
              <SelectItem value={item.id} key={item.id}>
                {item.path}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          size="sm"
          onClick={refresh}
          disabled={busy || loading}
        >
          <RefreshCw /> Refresh
        </Button>
        <Button size="sm" onClick={add} disabled={!binding.connected || busy}>
          <Plus /> New Prompt
        </Button>
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(14rem,0.7fr)_minmax(0,1.3fr)]">
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="border-b">
            <CardTitle>
              Available Prompts <Badge variant="outline">{rows.length}</Badge>
            </CardTitle>
            <CardDescription>
              {workspaceId
                ? "Workspace definitions override inherited global names."
                : "Global definitions"}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex min-h-0 flex-1 flex-col p-0">
            <OperatorDataTable
              rows={rows}
              getRowId={(row) => row.definition.name}
              selectedId={newPrompt ? undefined : selectedName}
              onRowClick={select}
              ariaLabel="Available prompts"
              emptyMessage={loading ? "Loading prompts…" : "No prompts in this scope"}
              columns={[
                {
                  id: "prompt",
                  header: "Prompt",
                  width: "55%",
                  sortValue: (row) => row.definition.name,
                  cell: (row) => (
                    <button
                      type="button"
                      className="font-medium text-left hover:underline focus-visible:outline-ring"
                      title={row.definition.name}
                      aria-label={`/${row.definition.name} ${row.inherited ? "Inherited" : row.overrides ? "Override" : "Defined"}`}
                      onClick={() => select(row)}
                    >
                      /{row.definition.name}
                    </button>
                  ),
                },
                {
                  id: "scope",
                  header: "Scope",
                  sortValue: (row) => row.scope,
                  cell: (row) => (
                    <span className="text-muted-foreground">{row.scope}</span>
                  ),
                },
                {
                  id: "origin",
                  header: "Origin",
                  cell: (row) =>
                    row.inherited
                      ? "Inherited"
                      : row.overrides
                        ? "Override"
                        : "Defined",
                },
              ]}
            />
          </CardContent>
        </Card>
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="border-b">
            <CardTitle>
              {newPrompt
                ? "New Prompt"
                : selected
                  ? "/" + selected.definition.name
                  : "Select a Prompt"}
            </CardTitle>
            <CardDescription>
              {selected?.inherited
                ? "Inherited global definition · Save creates a workspace override; original stays unchanged."
                : selected?.overrides
                  ? "Workspace definition overriding a global Prompt."
                  : "Scope-aware edits and Go-rendered preview"}
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <ScrollArea className="h-full min-h-0">
              {editable ? (
                <div className="flex flex-col gap-4 p-4">
                  <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="prompt-name">Name</Label>
                      <Input
                        id="prompt-name"
                        value={form.name}
                        disabled={!newPrompt}
                        maxLength={128}
                        onChange={(event) =>
                          setForm({ ...form, name: event.target.value })
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="prompt-description">Description</Label>
                      <Input
                        id="prompt-description"
                        value={form.description}
                        maxLength={4096}
                        onChange={(event) =>
                          setForm({ ...form, description: event.target.value })
                        }
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="prompt-content">
                      User message template
                    </Label>
                    <Textarea
                      id="prompt-content"
                      value={form.text}
                      rows={6}
                      disabled={!canEditMessages}
                      onChange={(event) =>
                        setForm({ ...form, text: event.target.value })
                      }
                    />
                    {!canEditMessages && (
                      <p className="text-xs text-muted-foreground">
                        Multiple messages or assistant roles: read-only here;
                        use an explicit structured editor to avoid destructive
                        conversion.
                      </p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="prompt-arguments">
                      Arguments (one per line: name | required/optional |
                      description)
                    </Label>
                    <Textarea
                      id="prompt-arguments"
                      value={form.argumentsText}
                      rows={3}
                      disabled={!canEditMessages}
                      onChange={(event) =>
                        setForm({ ...form, argumentsText: event.target.value })
                      }
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      onClick={() => void write()}
                      disabled={busy || !canEditMessages}
                    >
                      {selected?.inherited
                        ? "Create workspace override"
                        : mode === "create"
                          ? "Create Prompt"
                          : "Save Prompt"}
                    </Button>
                    {selected && !selected.inherited && (
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => setConfirmDelete(true)}
                        disabled={busy}
                      >
                        <Trash2 /> Delete this scope
                      </Button>
                    )}
                  </div>
                  {selected && (
                    <>
                      <div className="border-t pt-3">
                        <h3 className="text-sm font-medium">
                          Go-rendered preview
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          Preview uses the saved Go definition, not unsaved
                          editor changes. Provide required arguments; rendering
                          stays on Go.
                        </p>
                      </div>
                      {promptArguments.map((arg) => (
                        <div key={arg.name} className="space-y-1">
                          <Label htmlFor={"arg-" + arg.name}>
                            {arg.name}
                            {arg.required ? " · required" : ""}
                          </Label>
                          <Input
                            id={"arg-" + arg.name}
                            value={args[arg.name] ?? ""}
                            placeholder={arg.description}
                            onChange={(event) =>
                              setArgs({
                                ...args,
                                [arg.name]: event.target.value,
                              })
                            }
                          />
                        </div>
                      ))}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void inspect()}
                        disabled={busy}
                      >
                        Render preview
                      </Button>
                      {preview && (
                        <ScrollArea className="h-56 min-h-0 rounded-md border bg-muted/20">
                          <pre
                            aria-label="Go-rendered Prompt preview"
                            className="p-3 text-xs break-words whitespace-pre-wrap"
                          >
                            {preview}
                          </pre>
                        </ScrollArea>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <p className="p-5 text-sm text-muted-foreground">
                  Select a Prompt or create a new definition.
                </p>
              )}
            </ScrollArea>
          </CardContent>
        </Card>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete selected Prompt?</AlertDialogTitle>
            <AlertDialogDescription>
              Delete only /{selected?.definition.name} in {scope} scope. A
              global source will not be deleted when removing a workspace
              override.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => void destroy()}
            >
              Delete Prompt
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
