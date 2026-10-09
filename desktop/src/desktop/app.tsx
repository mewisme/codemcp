import { useEffect, useState } from "react"

import { DesktopControlCenter } from "./control-center"
import { DesktopMotionProvider } from "./motion/state"
import { Toaster } from "@/components/ui/sonner"
import { desktopSetupClient, type DesktopSetupClient } from "./setup/client"
import { DesktopSetupWizard } from "./setup/wizard"
import { DesktopTitlebar } from "./titlebar"

export function DesktopApp({
  client = desktopSetupClient,
}: {
  client?: DesktopSetupClient
}) {
  return (
    <DesktopMotionProvider>
      <div className="relative flex h-svh min-h-0 flex-col overflow-hidden bg-background">
        <DesktopTitlebar />
        <div className="min-h-0 flex-1 overflow-hidden">
          <DesktopAppContent client={client} />
        </div>
      </div>
      <Toaster />
    </DesktopMotionProvider>
  )
}

function DesktopAppContent({ client }: { client: DesktopSetupClient }) {
  const [ready, setReady] = useState<boolean | null>(null)
  const [error, setError] = useState("")

  useEffect(() => {
    let active = true
    void client
      .readOnboarding()
      .then((state) => {
        if (active) setReady(state.completed && state.completion_version === 1)
      })
      .catch((value) => {
        if (active) {
          setError(value instanceof Error ? value.message : String(value))
          setReady(false)
        }
      })
    return () => {
      active = false
    }
  }, [client])

  if (ready === null)
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading Desktop setup...
      </div>
    )

  if (!ready)
    return (
      <div className="h-full min-h-0">
        {error ? (
          <div className="sr-only" role="alert">
            {error}
          </div>
        ) : null}
        <DesktopSetupWizard client={client} onComplete={() => setReady(true)} />
      </div>
    )

  return <DesktopControlCenter setupClient={client} />
}
