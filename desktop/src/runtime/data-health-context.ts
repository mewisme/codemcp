import { createContext, useContext, useEffect, useId } from "react"

export type DataHealth = "delayed" | "error"

export type DataHealthReporter = (id: string, health: DataHealth | null) => void

// Transport state lives in the runtime shell phase; this context only carries
// whether the active page's data reads are stuck or failed, so the status bar
// can say so without owning any query state.
export const DataHealthReportContext = createContext<DataHealthReporter | null>(
  null
)
export const DataHealthStateContext = createContext<DataHealth | null>(null)

export function useDataHealthState(): DataHealth | null {
  return useContext(DataHealthStateContext)
}

export function useReportDataHealth(health: DataHealth | null) {
  const report = useContext(DataHealthReportContext)
  const id = useId()
  useEffect(() => {
    report?.(id, health)
    return () => report?.(id, null)
  }, [report, id, health])
}
