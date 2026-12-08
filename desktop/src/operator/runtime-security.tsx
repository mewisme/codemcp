import { RefreshCw } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { MCP_TOKEN_REVEAL_COMMAND, rotateMcpToken } from "@/native/protected"

import {
  changeMCPAuth,
  type MCPAuthStatus,
  migrateSecrets,
  type NotificationEvidence,
  readNotifications,
  readSecurity,
  type RuntimeSecurityBinding,
  verifyConfiguration,
} from "./runtime-security-model"

type Action =
  | "auth.enable"
  | "auth.disable"
  | "auth.rotate"
  | "migrate.legacy"
  | "migrate.envelopes"

function describeMcpRotation(receipt: {
  token_delivered: boolean
  delivery_error?: string
}) {
  if (receipt.token_delivered)
    return "MCP token rotated. The new token was copied to the system clipboard; paste it into your MCP client now, then clear the clipboard."
  const why =
    receipt.delivery_error === "stale_session"
      ? "The runtime session changed before the token could be copied."
      : "The system clipboard was unavailable."
  return (
    "MCP token rotated, but it was not copied. " +
    why +
    " Run `" +
    MCP_TOKEN_REVEAL_COMMAND +
    "` in a separate terminal to read it. Desktop did not rotate it again."
  )
}
const reason = (value: unknown) =>
  value instanceof Error ? value.message : "Go operation unavailable"
function State({ title, value }: { title: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border p-3">
      <span className="text-xs text-muted-foreground">{title}</span>
      <Badge variant="outline">{value}</Badge>
    </div>
  )
}
export function RuntimeSecurityPanel({
  binding,
}: {
  binding: RuntimeSecurityBinding
}) {
  const { targetId, runId, generation, connected } = binding
  const bound = useMemo(
    () => ({ targetId, runId, generation, connected }),
    [targetId, runId, generation, connected]
  )
  const ready =
    connected && Boolean(targetId && runId && Number.isSafeInteger(generation))
  const [auth, setAuth] = useState<MCPAuthStatus | null>(null)
  const [notifications, setNotifications] =
    useState<NotificationEvidence | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [revision, setRevision] = useState(0)
  const [confirmation, setConfirmation] = useState<Action | null>(null)
  const epoch = useRef(0)

  useEffect(() => {
    const token = ++epoch.current
    const ref = epoch
    queueMicrotask(() => {
      if (ref.current !== token) return
      setAuth(null)
      setNotifications(null)
      setLoading(ready)
      setError("")
    })
    if (ready)
      void Promise.allSettled([readSecurity(bound), readNotifications(bound)])
        .then(([a, n]) => {
          if (ref.current !== token) return
          if (a.status === "fulfilled") setAuth(a.value)
          if (n.status === "fulfilled") setNotifications(n.value)
          if (a.status === "rejected" || n.status === "rejected")
            setError("Go security or notification snapshot is unavailable")
        })
        .finally(() => {
          if (ref.current === token) setLoading(false)
        })
    return () => {
      ref.current++
    }
  }, [ready, bound, revision])

  async function run(action: () => Promise<string>) {
    if (!ready || busy) return
    const token = epoch.current
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const result = await action()
      if (epoch.current === token) {
        setNotice(result)
        setRevision((value) => value + 1)
      }
    } catch (err) {
      if (epoch.current === token) setError(reason(err))
    } finally {
      if (epoch.current === token) setBusy(false)
    }
  }
  function confirmAction(action: Action) {
    void run(async () => {
      if (action === "auth.rotate") {
        if (!bound.targetId || !bound.runId || bound.generation === undefined)
          throw new Error("Runtime binding is unavailable")
        return describeMcpRotation(
          await rotateMcpToken(
            {
              targetId: bound.targetId,
              generation: bound.generation,
              runId: bound.runId,
            },
            true
          )
        )
      }
      if (action === "auth.enable" || action === "auth.disable") {
        await changeMCPAuth(bound, action === "auth.enable")
        return "HTTP MCP authentication policy updated by Go"
      }
      return migrateSecrets(
        bound,
        action === "migrate.legacy" ? "legacy" : "envelopes"
      )
    })
  }
  return (
    <section
      className="flex min-w-0 flex-col gap-3 p-3"
      aria-label="Runtime security and maintenance"
    >
      {!ready && (
        <Alert role="status">
          <AlertDescription>
            Connect the current Go runtime to manage security.
          </AlertDescription>
        </Alert>
      )}
      {loading && <Skeleton className="h-16 w-full" />}
      {error && (
        <Alert role="alert" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      <Card size="sm">
        <CardHeader>
          <CardTitle>HTTP MCP authentication</CardTitle>
          <CardDescription>
            Loopback HTTP policy evidence from Go, independent of Cloudflare MCP
            authentication. Raw tokens and token hashes never enter this screen.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {auth ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <State
                title="Auth"
                value={auth.enabled ? "Enabled" : "Disabled"}
              />
              <State
                title="Token"
                value={auth.configured ? "Configured" : "Missing"}
              />
              <State
                title="Legacy bearer"
                value={auth.legacyBearer ? "Enabled" : "Disabled"}
              />
              <State
                title="Unauthenticated loopback"
                value={auth.unauthenticatedLoopback ? "Active" : "Not active"}
              />
              <State
                title="Cleartext HTTP"
                value={auth.cleartextHTTP ? "Active" : "Not active"}
              />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Authentication state has not been observed.
            </p>
          )}
          {auth?.cleartextHTTP && (
            <Alert>
              <AlertDescription>
                MCP cleartext HTTP is active. Review exposure in Runtime
                Configuration.
              </AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!ready || busy || !auth || auth.enabled}
              onClick={() => setConfirmation("auth.enable")}
            >
              Enable HTTP MCP authentication
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={!ready || busy || !auth || !auth.enabled}
              onClick={() => setConfirmation("auth.disable")}
            >
              Disable HTTP MCP authentication
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready || busy || !auth || !auth.enabled}
              onClick={() => setConfirmation("auth.rotate")}
            >
              Rotate and copy new MCP token
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready || busy}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshCw data-icon="inline-start" />
              Refresh
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Rotation is performed by the trusted native shell: the new token is
            copied straight to the system clipboard and never enters this
            screen. The system clipboard is shared with other applications and
            not every clipboard manager keeps it secret. If the copy fails, run
            {" "}
            <code>{MCP_TOKEN_REVEAL_COMMAND}</code> in a separate terminal.
          </p>
          <p className="text-xs text-muted-foreground">
            Disabling HTTP MCP authentication while the listener is enabled
            requires transports.http.security.allow_unauthenticated_loopback=true
            and transports.http.exposure.mode=none. Cloudflare bearer
            authentication is unaffected.
          </p>
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Cloudflare MCP authentication</CardTitle>
          <CardDescription>
            Independent public ingress policy under transports.cloudflare.auth.*.
            The MCP bearer credential is separate from the Dashboard connector
            token and from HTTP loopback authentication.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {auth ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <State title="Auth" value={auth.cloudflareEnabled ? "Enabled" : "Disabled"} />
              <State title="Bearer credential" value={auth.cloudflareConfigured ? "Configured" : "Missing"} />
              <State title="Legacy bearer" value={auth.cloudflareLegacyBearer ? "Enabled" : "Disabled"} />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Cloudflare authentication state has not been observed.</p>
          )}
          <p className="text-xs text-muted-foreground">
            Manage Cloudflare bearer authentication through Runtime Configuration.
            Public Cloudflare ingress requires bearer authentication; changing
            the local HTTP policy does not change these settings.
          </p>
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Go notification providers</CardTitle>
          <CardDescription>
            Go provider configuration uses canonical FieldSpec keys in Runtime
            Configuration. Desktop OS notifications remain in Desktop Settings.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {notifications ? (
            <>
              <State
                title="Coordinator"
                value={notifications.stopped ? "Stopped" : "Present"}
              />
              {notifications.providers.map((provider) => (
                <State
                  key={provider.id}
                  title={provider.id}
                  value={provider.enabled ? provider.health : "Disabled"}
                />
              ))}
              {!notifications.providers.length && (
                <p className="text-xs text-muted-foreground">
                  No registered Go provider observed.
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Provider health not observed.
            </p>
          )}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Configuration maintenance</CardTitle>
          <CardDescription>
            Go verification and released credential migrations.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!ready || busy}
              onClick={() =>
                void run(async () => {
                  const v = await verifyConfiguration(bound)
                  return (
                    "Verified configuration: " +
                    (v.files ?? "unknown") +
                    " files (" +
                    v.format +
                    ")"
                  )
                })
              }
            >
              Verify configuration
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready || busy}
              onClick={() => setConfirmation("migrate.legacy")}
            >
              Migrate legacy credentials
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready || busy}
              onClick={() => setConfirmation("migrate.envelopes")}
            >
              Migrate secret envelopes
            </Button>
          </div>
          <Separator />
          <p className="text-xs text-muted-foreground">
            FieldSpec configuration editing and patching are provided by the
            canonical Runtime Configuration dashboard, including notification
            provider settings.
          </p>
        </CardContent>
      </Card>
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm Go security change</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation === "auth.rotate"
                ? "Rotating invalidates the current HTTP MCP token: connected MCP clients will stop working until they use the new token. The new token is copied to the system clipboard, which other applications and clipboard managers can read."
                : "This may modify MCP access or persisted credential data. Existing clients could be disconnected. Go remains the authorization authority."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const action = confirmation
                setConfirmation(null)
                if (action) confirmAction(action)
              }}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
