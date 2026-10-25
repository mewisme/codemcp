import { useEffect, useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Toaster } from "@/components/ui/sonner"

import { DesktopMotionProvider } from "./motion/state"
import { type DesktopSetupClient, desktopSetupClient } from "./setup/client"
import { DesktopSetupWizard } from "./setup/wizard"
import { DesktopControlCenter } from "./shell/control-center"
import { DesktopStatusBar } from "./shell/statusbar"
import { DesktopTitlebar } from "./shell/titlebar"

export function DesktopApp({
  client = desktopSetupClient,
}: {
  client?: DesktopSetupClient
}) {
  const [nativeWebviewPage, setNativeWebviewPage] = useState(false)

  return (
    <DesktopMotionProvider>
      <div className="relative flex h-svh min-h-0 flex-col overflow-hidden bg-background">
        <DesktopAppContent
          client={client}
          onNativeWebviewPageChange={setNativeWebviewPage}
        />
      </div>
      <Toaster
        richColors
        {...(nativeWebviewPage
          ? {
              position: "top-right" as const,
              offset: { top: "calc(2.25rem + 0.5rem)" },
            }
          : {})}
      />
    </DesktopMotionProvider>
  )
}

function DesktopAppContent({
  client,
  onNativeWebviewPageChange,
}: {
  client: DesktopSetupClient
  onNativeWebviewPageChange: (active: boolean) => void
}) {
  const [ready, setReady] = useState<boolean | null>(null)
  const [error, setError] = useState("")
  const [readAttempt, setReadAttempt] = useState(0)

  useEffect(() => {
    let active = true
    void client
      .readOnboarding()
      .then((state) => {
        if (active) {
          setError("")
          setReady(state.completed && state.completion_version === 1)
        }
      })
      .catch((value) => {
        if (active) {
          setError(value instanceof Error ? value.message : String(value))
          setReady(null)
        }
      })
    return () => {
      active = false
    }
  }, [client, readAttempt])

  useEffect(() => {
    if (error) toast.error(error, { id: "desktop-onboarding-error" })
    else toast.dismiss("desktop-onboarding-error")
    return () => {
      toast.dismiss("desktop-onboarding-error")
    }
  }, [error])

  if (ready === null)
    return (
      <>
        <DesktopTitlebar />
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">
          {error ? (
            <>
              <p>Unable to read saved Desktop setup: {error}</p>
              <Button
                variant="outline"
                onClick={() => {
                  setError("")
                  setReadAttempt((attempt) => attempt + 1)
                }}
              >
                Retry setup state
              </Button>
            </>
          ) : (
            "Loading Desktop setup..."
          )}
        </div>
        <DesktopStatusBar
          label={error ? "Setup unavailable" : "Initializing"}
        />
      </>
    )

  if (!ready)
    return (
      <>
        <DesktopTitlebar />
        <div className="min-h-0 flex-1 overflow-hidden">
          <DesktopSetupWizard
            client={client}
            onComplete={() => setReady(true)}
          />
        </div>
        <DesktopStatusBar label="Desktop setup" />
      </>
    )

  return (
    <DesktopControlCenter
      setupClient={client}
      onNativeWebviewPageChange={onNativeWebviewPageChange}
    />
  )
}
