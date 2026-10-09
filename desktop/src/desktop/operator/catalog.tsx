import { useCallback, useEffect, useRef, useState } from "react"
import { AlignLeft, Play, RefreshCw, Search } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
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
import { JsonViewer } from "@/components/display/json-viewer"
import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { DesktopPageHeaderActions } from "../page-header-actions"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperationCatalog,
  type DesktopOperationDescriptor,
} from "@/desktop/native"
import {
  SCOPES,
  scopeForOperation,
  type DesktopCatalogScope,
} from "./catalog-model"

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function DesktopOperationBrowser({
  targetId,
  connected,
  generation,
  runId,
  initialScope = "Workspaces",
}: {
  targetId: string
  connected: boolean
  generation?: number
  runId?: string
  initialScope?: DesktopCatalogScope
}) {
  const [scope, setScope] = useState<DesktopCatalogScope | "All">(initialScope)
  const [inspectorTab, setInspectorTab] = useState("arguments")
  const [rowLimit, setRowLimit] = useState(100)
  const [search, setSearch] = useState("")
  const [operations, setOperations] = useState<DesktopOperationDescriptor[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [selected, setSelected] = useState<DesktopOperationDescriptor | null>(
    null
  )
  const [input, setInput] = useState("{}")
  const [result, setResult] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [confirmation, setConfirmation] = useState(false)
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)

  const load = useCallback(
    async (current: number) => {
      if (!connected || !targetId || epoch.current !== current) return
      setLoading(true)
      try {
        const rows: DesktopOperationDescriptor[] = []
        let offset = 0
        while (offset < 1024) {
          const page = await readDesktopOperationCatalog(
            targetId,
            offset,
            generation,
            runId
          )
          if (
            page.version !== 1 ||
            !Array.isArray(page.operations) ||
            page.operations.length > 32 ||
            page.total > 1024
          ) {
            throw new Error("Incompatible Desktop operation inventory")
          }
          rows.push(...page.operations)
          if (!page.next_offset) break
          if (page.next_offset <= offset)
            throw new Error("Invalid catalog cursor")
          offset = page.next_offset
        }
        if (epoch.current === current) {
          setOperations(rows)
          setError("")
        }
      } catch (cause) {
        if (epoch.current === current) {
          setOperations([])
          setError(errorText(cause))
        }
      } finally {
        if (epoch.current === current) setLoading(false)
      }
    },
    [connected, targetId, generation, runId]
  )

  useEffect(() => {
    const current = ++epoch.current
    const epochRef = epoch
    if (connected && targetId) {
      const timer = window.setTimeout(() => {
        if (epoch.current === current) void load(current)
      }, 0)
      return () => {
        epochRef.current++
        window.clearTimeout(timer)
      }
    }
    queueMicrotask(() => {
      if (epoch.current === current) {
        setOperations([])
        setSelected(null)
        setResult(null)
      }
    })
    return () => {
      epochRef.current++
    }
  }, [connected, targetId, revision, load])

  function pick(operation: DesktopOperationDescriptor) {
    setSelected(operation)
    setInspectorTab("arguments")
    setInput("{}")
    setResult(null)
    setError("")
  }

  async function run(confirmed = false) {
    if (
      !selected ||
      !connected ||
      !targetId ||
      busy ||
      !selected.readiness.ready ||
      selected.presentation.input === "protected-secret"
    )
      return
    let parsed: unknown
    try {
      if (input.length > 16384)
        throw new Error("Operation input exceeds the Desktop form limit")
      parsed = JSON.parse(input)
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        throw new Error("Operation input must be a JSON object")
      }
    } catch (cause) {
      setError(errorText(cause))
      return
    }
    const category = String(selected.presentation.category ?? "")
    if (!confirmed && category !== "read") {
      setConfirmation(true)
      return
    }
    setBusy(true)
    setError("")
    try {
      const data = await invokeDesktopRuntimeOperation(
        selected.id,
        parsed,
        confirmed,
        targetId,
        generation,
        runId
      )
      setResult(data)
      setInspectorTab("response")
      setConfirmation(false)
    } catch (cause) {
      setError(errorText(cause))
      setConfirmation(false)
    } finally {
      setBusy(false)
    }
  }

  const matching = operations.filter((item) =>
    `${item.id} ${String(item.presentation.title ?? "")}`
      .toLowerCase()
      .includes(search.toLowerCase())
  )
  const visible = matching.filter(
    (item) =>
      search.trim() !== "" ||
      scope === "All" ||
      scopeForOperation(item.id) === scope
  )
  const counts = Object.fromEntries(
    SCOPES.map((name) => [
      name,
      matching.filter((item) => scopeForOperation(item.id) === name).length,
    ])
  )
  const category = selected
    ? String(selected.presentation.category ?? selected.kind)
    : ""
  const executable = Boolean(
    selected &&
    connected &&
    selected.readiness.ready &&
    selected.presentation.input !== "protected-secret"
  )
  return (
    <section
      aria-label="Desktop advanced operations"
      className="flex flex-col gap-4"
    >
      <DesktopPageHeaderActions>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="Refresh operations"
          title="Refresh operations"
          disabled={!connected || loading}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw />
        </Button>
      </DesktopPageHeaderActions>
      {!connected ? (
        <Alert>
          <AlertDescription>
            Connect a runtime before opening advanced operations.
          </AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Card size="sm">
        <CardHeader>
          <CardTitle>
            {scope} operations <Badge variant="outline">{visible.length}</Badge>
          </CardTitle>
          <CardDescription>
            {loading
              ? "Loading runtime catalog…"
              : "Each action remains subject to the runtime readiness, authorization, and confirmation policy."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-3">
          <InputGroup>
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search operations"
              placeholder="Search all operations…"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setRowLimit(100)
              }}
            />
          </InputGroup>
          <div className="grid min-w-0 gap-3 lg:grid-cols-[minmax(10rem,0.8fr)_minmax(0,2.2fr)]">
            <nav
              aria-label="Operation scopes"
              className="flex min-w-0 flex-col gap-1 rounded-lg border p-2 lg:sticky lg:top-2 lg:self-start"
            >
              <Select
                value={scope}
                onValueChange={(value) => {
                  setScope(value as DesktopCatalogScope | "All")
                  setRowLimit(100)
                }}
              >
                <SelectTrigger
                  aria-label="Operator scope"
                  className="w-full lg:hidden"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="All">
                      All operations ({matching.length})
                    </SelectItem>
                    {SCOPES.map((name) => (
                      <SelectItem key={name} value={name}>
                        {name} ({counts[name]})
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <ScrollArea className="hidden h-[min(75vh,36rem)] min-w-0 lg:block">
                <div className="flex flex-col gap-0.5">
                  {(["All", ...SCOPES] as const).map((name) => (
                    <Button
                      key={name}
                      size="sm"
                      variant="ghost"
                      className={`min-w-0 justify-between ${scope === name ? "desktop-selected-surface" : ""}`}
                      onClick={() => {
                        setScope(name)
                        setRowLimit(100)
                      }}
                      aria-current={scope === name ? "page" : undefined}
                    >
                      <span className="truncate">{name}</span>
                      <span className="text-xs text-muted-foreground">
                        {name === "All" ? matching.length : counts[name]}
                      </span>
                    </Button>
                  ))}
                </div>
              </ScrollArea>
            </nav>
            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">Operation catalog</span>
                <Badge variant="secondary">{visible.length} operations</Badge>
              </div>
              <ScrollArea
                className="h-80 min-w-0 rounded-lg border"
                aria-label="Operation list"
              >
                <div className="flex min-w-0 flex-col gap-1 p-2">
                  {!visible.length && !loading && (
                    <Empty className="py-6">
                      <EmptyHeader>
                        <EmptyTitle>No matching operations</EmptyTitle>
                        <EmptyDescription>
                          Try another scope or search term.
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  )}
                  {visible.slice(0, rowLimit).map((operation) => (
                    <Button
                      key={operation.id}
                      variant="ghost"
                      className={`h-auto min-w-0 justify-start px-3 py-2 text-left whitespace-normal ${selected?.id === operation.id ? "desktop-selected-surface" : ""}`}
                      onClick={() => pick(operation)}
                      aria-pressed={selected?.id === operation.id}
                    >
                      <div className="flex w-full min-w-0 items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span className="text-xs font-medium break-all">
                            {String(
                              operation.presentation.title ?? operation.id
                            )}
                          </span>
                          <span className="font-mono text-xs break-all text-muted-foreground">
                            {operation.id}
                          </span>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <Badge variant="outline">
                            {String(
                              operation.presentation.category ?? operation.kind
                            )}
                          </Badge>
                          {!operation.readiness.ready && (
                            <Badge variant="destructive">Unavailable</Badge>
                          )}
                        </div>
                      </div>
                    </Button>
                  ))}
                  {visible.length > rowLimit && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setRowLimit((limit) => Math.min(limit + 100, 1024))
                      }
                    >
                      Show more operations ({visible.length - rowLimit}{" "}
                      remaining)
                    </Button>
                  )}
                </div>
              </ScrollArea>
              {selected ? (
                <div
                  className="flex min-w-0 flex-col gap-3 rounded-lg border p-3"
                  aria-label="Operation inspector"
                >
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-col gap-1">
                      <h3 className="text-sm font-semibold break-all">
                        {String(selected.presentation.title ?? selected.id)}
                      </h3>
                      <p className="font-mono text-xs break-all text-muted-foreground">
                        {selected.id}
                      </p>
                    </div>
                    <div className="flex gap-1">
                      <Badge variant="outline">{category}</Badge>
                      <Badge variant={executable ? "secondary" : "destructive"}>
                        {executable ? "Available" : "Unavailable"}
                      </Badge>
                    </div>
                  </div>
                  {!selected.readiness.ready && (
                    <Alert>
                      <AlertDescription>
                        Runtime reports this operation as unavailable. Inspect
                        its metadata or choose another operation.
                      </AlertDescription>
                    </Alert>
                  )}
                  {selected.presentation.input === "protected-secret" && (
                    <Alert>
                      <AlertDescription>
                        Protected credentials must be edited through canonical
                        Settings, not this JSON editor.
                      </AlertDescription>
                    </Alert>
                  )}
                  <Tabs
                    value={inspectorTab}
                    onValueChange={setInspectorTab}
                    className="min-w-0"
                  >
                    <DetailTabsList>
                      <TabsTrigger value="arguments">Arguments</TabsTrigger>
                      <TabsTrigger value="response">Response</TabsTrigger>
                      <TabsTrigger value="schema">Metadata</TabsTrigger>
                    </DetailTabsList>
                    <TabsContent
                      value="arguments"
                      className="flex min-w-0 flex-col gap-3 pt-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          Request arguments · JSON object
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            try {
                              setInput(
                                JSON.stringify(JSON.parse(input), null, 2)
                              )
                            } catch (cause) {
                              setError(errorText(cause))
                            }
                          }}
                        >
                          <AlignLeft data-icon="inline-start" /> Format
                        </Button>
                      </div>
                      <Textarea
                        aria-label="Operation JSON input"
                        value={input}
                        onChange={(event) => setInput(event.target.value)}
                        rows={6}
                        className="min-w-0 font-mono text-xs"
                        disabled={
                          selected.presentation.input === "protected-secret"
                        }
                      />
                      <div className="flex justify-end">
                        <Button
                          size="sm"
                          disabled={!executable || busy}
                          onClick={() => void run()}
                        >
                          <Play data-icon="inline-start" />{" "}
                          {category === "read" ? "Read" : "Review and run"}
                        </Button>
                      </div>
                    </TabsContent>
                    <TabsContent value="response" className="min-w-0 pt-3">
                      {result !== null ? (
                        <div aria-label="Operation result" className="min-w-0">
                          <JsonViewer key={selected.id} value={result} />
                        </div>
                      ) : (
                        <Empty className="py-6">
                          <EmptyHeader>
                            <EmptyTitle>No response yet</EmptyTitle>
                            <EmptyDescription>
                              Execute the selected operation to inspect its
                              response.
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>
                      )}
                    </TabsContent>
                    <TabsContent value="schema" className="min-w-0 pt-3">
                      <JsonViewer
                        value={{
                          id: selected.id,
                          kind: selected.kind,
                          presentation: selected.presentation,
                          readiness: selected.readiness,
                        }}
                      />
                    </TabsContent>
                  </Tabs>
                </div>
              ) : (
                <Empty className="rounded-lg border py-7">
                  <EmptyHeader>
                    <EmptyTitle>Select an operation</EmptyTitle>
                    <EmptyDescription>
                      Inspect arguments, metadata, and runtime response.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
      <AlertDialog open={confirmation} onOpenChange={setConfirmation}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm canonical operation</AlertDialogTitle>
            <AlertDialogDescription>
              {selected?.id} can modify runtime state. Review arguments before
              confirming; Go validates authorization and effects.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="min-w-0 rounded-lg border p-2">
            <pre className="max-h-48 font-mono text-xs break-all whitespace-pre-wrap">
              {input}
            </pre>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={
                selected?.presentation.danger === "destructive"
                  ? "destructive"
                  : "default"
              }
              disabled={busy}
              onClick={() => void run(true)}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
