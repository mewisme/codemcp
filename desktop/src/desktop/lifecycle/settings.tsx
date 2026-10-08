import { useEffect, useState } from "react"
import { LogOut, Minimize2 } from "lucide-react"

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
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
} from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"

import {
  desktopTrayAvailable,
  hideDesktop,
  launcherStartupEnabled,
  quitDesktop,
  setLauncherStartup,
} from "../native"

function message(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function DesktopLauncherSettings() {
  const [startup, setStartup] = useState<boolean | null>(null)
  const [trayAvailable, setTrayAvailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [quitOpen, setQuitOpen] = useState(false)

  useEffect(() => {
    let closed = false
    void launcherStartupEnabled()
      .then((enabled) => {
        if (!closed) setStartup(enabled)
      })
      .catch((cause) => {
        if (!closed) setError(message(cause))
      })
    void desktopTrayAvailable()
      .then((available) => {
        if (!closed) setTrayAvailable(available)
      })
      .catch(() => {
        if (!closed) setTrayAvailable(false)
      })
    return () => {
      closed = true
    }
  }, [])

  async function updateStartup(enabled: boolean) {
    if (busy || startup === null) return
    setBusy(true)
    setError("")
    try {
      setStartup(await setLauncherStartup(enabled))
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Desktop launcher</CardTitle>
        <CardDescription>
          Launcher preferences are independent of the CodeMCP Go runtime.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor="launcher-startup">
              Launch at sign-in
            </FieldLabel>
            <FieldDescription>
              Open CodeMCP Desktop when you sign in to this computer. This does
              not start or stop the runtime.
            </FieldDescription>
          </FieldContent>
          <Switch
            id="launcher-startup"
            checked={startup ?? false}
            onCheckedChange={(value) => void updateStartup(value)}
            disabled={startup === null || busy}
            aria-label="Launch Desktop at sign-in"
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!trayAvailable}
            onClick={() =>
              void hideDesktop().catch((cause) => setError(message(cause)))
            }
          >
            <Minimize2 data-icon="inline-start" /> Hide to tray
          </Button>
          <Button size="sm" variant="outline" onClick={() => setQuitOpen(true)}>
            <LogOut data-icon="inline-start" /> Quit Desktop
          </Button>
        </div>
        {!trayAvailable ? (
          <p className="text-sm text-muted-foreground">
            System tray is unavailable on this desktop. Closing the window will
            quit Desktop without stopping Go.
          </p>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
      <AlertDialog open={quitOpen} onOpenChange={setQuitOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Quit CodeMCP Desktop?</AlertDialogTitle>
            <AlertDialogDescription>
              The Desktop launcher and native WebViews will close. Your managed
              Go runtime and agents will continue running. To stop the runtime,
              use the separate Stop Runtime action in Runtime.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Desktop open</AlertDialogCancel>
            <AlertDialogAction onClick={() => void quitDesktop()}>
              Quit Desktop only
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
