import { createContext, useContext } from "react"

import type { RuntimeClient } from "@/lib/runtime-client"

export const RuntimeClientContext = createContext<RuntimeClient | null>(null)

export function useRuntimeClient() {
  const client = useContext(RuntimeClientContext)
  if (!client) throw new Error("RuntimeClientProvider is required")
  return client
}
