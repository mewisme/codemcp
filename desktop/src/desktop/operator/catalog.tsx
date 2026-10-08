import { useCallback, useEffect, useRef, useState } from "react"
import { Play, RefreshCw } from "lucide-react"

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
import { StructuredOutputViewer } from "@/components/ui/localmode/structured-output-viewer"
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Search } from "lucide-react"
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
  const [scope, setScope] = useState<DesktopCatalogScope>(initialScope)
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
      setConfirmation(false)
    } catch (cause) {
      setError(errorText(cause))
      setConfirmation(false)
    } finally {
      setBusy(false)
    }
  }

  const visible = operations.filter(
    (item) =>
      scopeForOperation(item.id) === scope &&
      `${item.id} ${String(item.presentation.title ?? "")}`
        .toLowerCase()
        .includes(search.toLowerCase())
  )
  return (
    <section
      aria-label="Desktop advanced operations"
      className="flex flex-col gap-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">
            Advanced operations
          </h2>
          <p className="text-sm text-muted-foreground">
            Canonical Go capability inventory, separated by scope. Admin HTTP is
            not required.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!connected || loading}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw data-icon="inline-start" /> Refresh
        </Button>
      </div>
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
        <CardContent className="flex flex-wrap items-center gap-2 pt-3">
          <Select
            value={scope}
            onValueChange={(value) => {
              setScope(value as DesktopCatalogScope)
              setRowLimit(100)
              setSelected(null)
              setResult(null)
            }}
          >
            <SelectTrigger
              aria-label="Operator scope"
              className="w-full sm:w-56"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {SCOPES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <InputGroup className="min-w-48 flex-1">
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search operations"
              placeholder="Filter operations…"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setRowLimit(100)
              }}
            />
          </InputGroup>
          <Badge variant="secondary">{visible.length} operations</Badge>
        </CardContent>
      </Card>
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
        <CardContent className="flex flex-col gap-3">
          {!visible.length && !loading ? (
            <Empty className="py-8">
              <EmptyHeader>
                <EmptyTitle>No matching operations</EmptyTitle>
                <EmptyDescription>
                  Try another scope or search term.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : null}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Operation</TableHead>
                <TableHead className="w-28">Availability</TableHead>
                <TableHead className="w-20 text-right">Inspect</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.slice(0, rowLimit).map((operation) => (
                <TableRow key={operation.id}>
                  <TableCell className="min-w-0">
                    <div className="font-medium break-all">
                      {String(operation.presentation.title ?? operation.id)}
                    </div>
                    <div className="font-mono text-xs break-all text-muted-foreground">
                      {operation.id}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">
                      {operation.readiness.ready
                        ? String(
                            operation.presentation.category ?? operation.kind
                          )
                        : "Unavailable"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!operation.readiness.ready}
                      onClick={() => pick(operation)}
                    >
                      Open
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {visible.length > rowLimit ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setRowLimit((limit) => Math.min(limit + 100, 1024))
              }
            >
              Show more operations ({visible.length - rowLimit} remaining)
            </Button>
          ) : null}
        </CardContent>
      </Card>
      {selected ? (
        <Card size="sm">
          <CardHeader>
            <CardTitle>
              {String(selected.presentation.title ?? selected.id)}
            </CardTitle>
            <CardDescription>
              {selected.id} ·{" "}
              {String(selected.presentation.category ?? selected.kind)}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              Parameters must follow the canonical operation input schema.
              Values are kept in memory only.
            </p>
            {selected.presentation.input === "protected-secret" ? (
              <Alert>
                <AlertDescription>
                  Protected credentials must be edited through the canonical
                  Settings setup flow, not the advanced JSON editor.
                </AlertDescription>
              </Alert>
            ) : null}
            <Textarea
              aria-label="Operation JSON input"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              rows={5}
              className="font-mono text-xs"
              disabled={selected.presentation.input === "protected-secret"}
            />
            <Button
              size="sm"
              disabled={
                !connected ||
                busy ||
                !selected.readiness.ready ||
                selected.presentation.input === "protected-secret"
              }
              onClick={() => void run()}
            >
              <Play data-icon="inline-start" />{" "}
              {String(selected.presentation.category ?? "") === "read"
                ? "Read"
                : "Review and run"}
            </Button>
            {result !== null ? (
              <div aria-label="Operation result" className="min-w-0">
                <StructuredOutputViewer object={result} />
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
      <AlertDialog open={confirmation} onOpenChange={setConfirmation}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm canonical operation</AlertDialogTitle>
            <AlertDialogDescription>
              {selected?.id} can modify runtime state. Read the parameters
              before confirming; Go validates authorization and effects.
            </AlertDialogDescription>
          </AlertDialogHeader>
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
