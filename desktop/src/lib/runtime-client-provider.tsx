import type { ReactNode } from "react"

import type { RuntimeClient } from "@/lib/runtime-client"
import { RuntimeClientContext } from "@/lib/runtime-client-context"

export function RuntimeClientProvider({
  children,
  client,
}: {
  children: ReactNode
  client: RuntimeClient
}) {
  return (
    <RuntimeClientContext.Provider value={client}>
      {children}
    </RuntimeClientContext.Provider>
  )
}
