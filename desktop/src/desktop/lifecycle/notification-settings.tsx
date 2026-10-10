import { useEffect, useState } from "react"
import { Bell, BellOff, RefreshCw } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import { Field, FieldContent, FieldDescription } from "@/components/ui/field"

import {
  readDesktopNotificationPreferences,
  setDesktopNotificationPreferences,
  type DesktopNotificationPreferences,
} from "../native"

const notificationTypes: {
  key: "approval" | "completion" | "background"
  label: string
  description: string
}[] = [
  {
    key: "approval",
    label: "Approval requests",
    description:
      "Show a system alert for new approval requests. Review dialogs remain available even when this is off.",
  },
  {
    key: "completion",
    label: "Agent completions",
    description: "Show a system alert when an agent completes or fails.",
  },
  {
    key: "background",
    label: "Background jobs",
    description: "Show a system alert when a background task finishes.",
  },
]

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function DesktopNotificationSettings() {
  const [preferences, setPreferences] =
    useState<DesktopNotificationPreferences | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void readDesktopNotificationPreferences()
      .then((value) => {
        if (active) setPreferences(value)
      })
      .catch((cause) => {
        if (!active) return
        setPreferences(null)
        setLoadError(errorText(cause))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  function retry() {
    setLoading(true)
    setLoadError(null)
    void readDesktopNotificationPreferences()
      .then((value) => setPreferences(value))
      .catch((cause) => {
        setPreferences(null)
        setLoadError(errorText(cause))
      })
      .finally(() => setLoading(false))
  }

  async function update(
    key: keyof DesktopNotificationPreferences,
    enabled: boolean
  ) {
    if (!preferences || loading || saving) return
    const next = { ...preferences, [key]: enabled }
    setSaving(true)
    try {
      // The native host is the only authority for these device-local settings.
      // Keep the displayed value unchanged until it confirms persistence.
      setPreferences(await setDesktopNotificationPreferences(next))
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  const blocked = loading || saving || preferences === null
  const categoriesDisabled = blocked || !preferences?.enabled

  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      data-desktop-notifications-page
    >
      <Card size="sm">
        <CardHeader>
          <div className="flex items-center gap-2">
            {preferences?.enabled === false ? (
              <BellOff
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
            ) : (
              <Bell
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            <CardTitle>Desktop notifications</CardTitle>
          </div>
          <CardDescription>
            Control native system notifications from this Desktop launcher.
            Shell and Telegram channels are managed separately by the runtime.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {loadError ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3">
              <p role="alert" className="min-w-0 text-sm text-destructive">
                Could not load Desktop notification preferences: {loadError}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={retry}
                disabled={loading}
              >
                <RefreshCw data-icon="inline-start" />
                Retry
              </Button>
            </div>
          ) : null}
          <Field>
            <FieldContent>
              <DesktopSwitcher
                id="desktop-native-notifications"
                label="Enable system notifications"
                ariaLabel="Enable Desktop system notifications"
                checked={preferences?.enabled ?? false}
                disabled={blocked}
                onCheckedChange={(value) => void update("enabled", value)}
              />
              <FieldDescription>
                Turns off only this launcher's OS toasts, not runtime events,
                approval dialogs, or notifications sent through other clients.
              </FieldDescription>
            </FieldContent>
          </Field>
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Events</CardTitle>
          <CardDescription>
            Choose which events can show an OS notification. Runtime-wide event
            settings still take precedence.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {notificationTypes.map((item) => (
            <Field key={item.key}>
              <FieldContent>
                <DesktopSwitcher
                  id={`desktop-notification-${item.key}`}
                  label={item.label}
                  ariaLabel={item.label}
                  checked={preferences?.[item.key] ?? false}
                  disabled={categoriesDisabled}
                  onCheckedChange={(value) => void update(item.key, value)}
                />
                <FieldDescription>{item.description}</FieldDescription>
              </FieldContent>
            </Field>
          ))}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>When Desktop is open</CardTitle>
          <CardDescription>
            Avoid duplicate attention signals while using CodeMCP Desktop.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Field>
            <FieldContent>
              <DesktopSwitcher
                id="desktop-notification-focused"
                label="Suppress OS notifications while focused"
                ariaLabel="Suppress OS notifications while Desktop is focused"
                checked={preferences?.suppress_when_focused ?? false}
                disabled={categoriesDisabled}
                onCheckedChange={(value) =>
                  void update("suppress_when_focused", value)
                }
              />
              <FieldDescription>
                In-app approval dialogs and other visible status surfaces are
                not affected.
              </FieldDescription>
            </FieldContent>
          </Field>
        </CardContent>
      </Card>
      <p className="px-1 text-xs text-muted-foreground">
        These preferences are stored on this device and apply to every runtime
        connected to this Desktop launcher.
      </p>
    </section>
  )
}
