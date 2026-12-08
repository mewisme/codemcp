import { type ReactNode, useCallback, useState } from "react"

import {
  type DataHealth,
  DataHealthReportContext,
  DataHealthStateContext,
} from "@/runtime/data-health-context"

export function DataHealthProvider({ children }: { children: ReactNode }) {
  const [reports, setReports] = useState<Record<string, DataHealth>>({})
  const report = useCallback((id: string, health: DataHealth | null) => {
    setReports((current) => {
      if (health === null) {
        if (!(id in current)) return current
        const rest = { ...current }
        delete rest[id]
        return rest
      }
      return current[id] === health ? current : { ...current, [id]: health }
    })
  }, [])
  const values = Object.values(reports)
  const state: DataHealth | null = values.includes("error")
    ? "error"
    : values.includes("delayed")
      ? "delayed"
      : null
  return (
    <DataHealthReportContext.Provider value={report}>
      <DataHealthStateContext.Provider value={state}>
        {children}
      </DataHealthStateContext.Provider>
    </DataHealthReportContext.Provider>
  )
}
