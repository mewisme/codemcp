import type { ReactNode } from "react"

import { RuntimeClientContext } from "@/lib/runtime-client-context"
import type { RuntimeClient } from "@/lib/runtime-client"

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
