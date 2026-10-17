import { useCallback, useEffect, useRef, useState } from "react"

import type { DesktopOperationDescriptor } from "@/native/operator"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperationCatalog,
} from "@/native/operator"

import {
  type DesktopCatalogScope,
  scopeForOperation,
  SCOPES,
} from "./catalog-model"

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function useCatalogBrowser({
  targetId,
  connected,
  generation,
  runId,
  initialScope,
}: {
  targetId: string
  connected: boolean
  generation?: number
  runId?: string
  initialScope: DesktopCatalogScope
}) {
  const [scope, setScope] = useState<DesktopCatalogScope | "All">(initialScope)
  const [inspectorTab, setInspectorTab] = useState("arguments")
  const [rowLimit, setRowLimit] = useState(100)
  const [search, setSearch] = useState("")
  const [operations, setOperations] = useState<DesktopOperationDescriptor[]>([])
  const binding = JSON.stringify([targetId, generation, runId, connected])
  const [loadedBinding, setLoadedBinding] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [selection, setSelection] = useState<{
    binding: string
    operation: DesktopOperationDescriptor
  } | null>(null)
  const selected = selection?.binding === binding ? selection.operation : null
  const [input, setInput] = useState("{}")
  const [result, setResult] = useState<unknown>(null)
  const [busyBinding, setBusyBinding] = useState<string | null>(null)
  const busy = busyBinding === binding
  const inFlight = useRef<string | null>(null)
  const [confirmationBinding, setConfirmationBinding] = useState<string | null>(
    null
  )
  const confirmation = confirmationBinding === binding
  const setConfirmation = (open: boolean) =>
    setConfirmationBinding(open ? binding : null)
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
          setLoadedBinding(binding)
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
    [connected, targetId, generation, runId, binding]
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
        setSelection(null)
        setResult(null)
      }
    })
    return () => {
      epochRef.current++
    }
  }, [connected, targetId, revision, load])

  function pick(operation: DesktopOperationDescriptor) {
    setSelection({ binding, operation })
    setInspectorTab("arguments")
    setInput("{}")
    setResult(null)
    setError("")
  }

  function clearSelection() {
    setSelection(null)
    setResult(null)
    setError("")
  }

  async function run(confirmed = false) {
    if (
      !selected ||
      !connected ||
      !targetId ||
      busy ||
      inFlight.current === binding ||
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
    const current = epoch.current
    inFlight.current = binding
    setBusyBinding(binding)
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
      if (epoch.current === current) {
        setResult(data)
        setInspectorTab("response")
        setConfirmation(false)
      }
    } catch (cause) {
      if (epoch.current === current) {
        setError(errorText(cause))
        setConfirmation(false)
      }
    } finally {
      if (inFlight.current === binding) inFlight.current = null
      if (epoch.current === current) setBusyBinding(null)
    }
  }

  const currentOperations = loadedBinding === binding ? operations : []
  const matching = currentOperations.filter((item) =>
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

  return {
    scope,
    setScope,
    inspectorTab,
    setInspectorTab,
    rowLimit,
    setRowLimit,
    search,
    setSearch,
    operations: currentOperations,
    loading,
    error,
    setError,
    selected,
    input,
    setInput,
    result,
    busy,
    confirmation,
    setConfirmation,
    setRevision,
    pick,
    clearSelection,
    run,
    matching,
    visible,
    counts,
    category,
    executable,
  }
}
