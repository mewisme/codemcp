import { useEffect, useState, type ReactNode } from "react"
import { LogOut, Minimize2, MonitorCog } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Field, FieldContent, FieldDescription } from "@/components/ui/field"
import { Separator } from "@/components/ui/separator"
import { DesktopNativeConfirmation } from "../native-confirmation"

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

export function DesktopLauncherSettings({ footer }: { footer?: ReactNode }) {
  const [startup, setStartup] = useState<boolean | null>(null)
  const [trayAvailable, setTrayAvailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [quitOpen, setQuitOpen] = useState(false)

  useEffect(() => {
    let closed = false
    void launcherStartupEnabled()
      .then((enabled) => {
        if (!closed) setStartup(enabled)
      })
      .catch((cause) => {
        if (!closed) toast.error(message(cause))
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
    try {
      setStartup(await setLauncherStartup(enabled))
      toast.success(
        enabled ? "Launch at sign-in enabled" : "Launch at sign-in disabled"
      )
    } catch (cause) {
      toast.error(message(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card size="sm" className="gap-0 py-0">
      <CardHeader className="p-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
            <MonitorCog
              className="size-5 text-muted-foreground"
              aria-hidden="true"
            />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle>Desktop preferences</CardTitle>
            <CardDescription>
              Startup, window behavior and application details.
            </CardDescription>
          </div>
        </div>
      </CardHeader>
      <Separator />
      <CardContent className="flex flex-col gap-0 px-0">
        <div className="p-4">
          <Field>
            <FieldContent>
              <DesktopSwitcher
                id="launcher-startup"
                label="Launch at sign-in"
                checked={startup ?? false}
                onCheckedChange={(value) => void updateStartup(value)}
                disabled={startup === null || busy}
                ariaLabel="Launch Desktop at sign-in"
              />
              <FieldDescription>
                Open CodeMCP Desktop when you sign in to this computer. This
                does not start or stop the runtime.
              </FieldDescription>
            </FieldContent>
          </Field>
        </div>
        <Separator />
        <div className="flex flex-col gap-3 p-4">
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Window actions</p>
            <p className="text-xs text-muted-foreground">
              Control the Desktop app without stopping your runtime.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!trayAvailable}
              onClick={() =>
                void hideDesktop().catch((cause) => toast.error(message(cause)))
              }
            >
              <Minimize2 data-icon="inline-start" /> Hide to tray
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setQuitOpen(true)}
            >
              <LogOut data-icon="inline-start" /> Quit Desktop
            </Button>
          </div>
          {!trayAvailable ? (
            <p className="text-sm text-muted-foreground">
              System tray is unavailable on this desktop. Closing the window
              will quit Desktop without stopping Go.
            </p>
          ) : null}
        </div>
        {footer ? (
          <>
            <Separator />
            <div className="p-4">{footer}</div>
          </>
        ) : null}
      </CardContent>
      <DesktopNativeConfirmation
        id="quit-desktop"
        open={quitOpen}
        onOpenChange={setQuitOpen}
        title="Quit CodeMCP Desktop?"
        description="The Desktop launcher and native WebViews will close. Your managed Go runtime and agents will continue running. To stop the runtime, use the separate Stop Runtime action in Runtime."
        cancelLabel="Keep Desktop open"
        confirmLabel="Quit Desktop only"
        onConfirm={() => void quitDesktop()}
      />
    </Card>
  )
}
