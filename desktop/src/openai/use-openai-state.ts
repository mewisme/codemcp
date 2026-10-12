import { useCallback, useEffect, useState } from "react"

import { type DesktopOpenAIState, readDesktopOpenAIState } from "@/native"

export function useOpenAIState(connected: boolean, targetId: string) {
  const [data, setData] = useState<DesktopOpenAIState | null>(null)
  const [error, setError] = useState("")
  const [refreshCount, setRefreshCount] = useState(0)
  const refresh = useCallback(() => setRefreshCount((value) => value + 1), [])

  useEffect(() => {
    let disposed = false
    if (!connected || !targetId) return
    const load = async () => {
      try {
        const state = await readDesktopOpenAIState()
        if (!disposed && state.target_id === targetId) {
          setData(state)
          setError("")
        }
      } catch (value) {
        if (!disposed)
          setError(value instanceof Error ? value.message : String(value))
      }
    }
    void load()
    const interval = window.setInterval(() => void load(), 1200)
    return () => {
      disposed = true
      window.clearInterval(interval)
    }
  }, [connected, targetId, refreshCount])

  return {
    data: connected && data?.target_id === targetId ? data : null,
    error,
    refresh,
  }
}
