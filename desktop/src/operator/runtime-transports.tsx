import { RefreshCw } from "lucide-react"
import { useEffect, useMemo, useState } from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type { IntegrationBinding } from "@/operator/integrations/model"

import {
  readTransportSnapshot,
  type TransportID,
  type TransportSnapshot,
} from "./runtime-transports-model"

const names: Record<TransportID, string> = {
  http: "HTTP MCP",
  cloudflare: "Cloudflare Quick / Managed",
  openai: "OpenAI Secure MCP Tunnel",
}
const descriptions: Record<TransportID, string> = {
  http: "Local HTTP transport. Its authentication policy does not control Cloudflare ingress.",
  cloudflare:
    "Independent public MCP ingress. Quick and Dashboard-managed connectors can be configured separately.",
  openai: "OpenAI profile tunnel, separate from local HTTP and Cloudflare.",
}
const states = (value: boolean) => (value ? "Enabled" : "Disabled")

function TransportCard({
  id,
  snapshot,
}: {
  id: TransportID
  snapshot: TransportSnapshot
}) {
  const settings = snapshot.settings[id]
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{names[id]}</CardTitle>
        <CardDescription>{descriptions[id]}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {id === "http" && (
          <p className="text-xs text-muted-foreground">
            Listening state and the loopback endpoint must be confirmed by the
            running Go runtime. Configured does not mean listening.
          </p>
        )}
        {id === "cloudflare" &&
          (snapshot.cloudflare ? (
            <div className="space-y-2 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span>Embedded module</span>
                <Badge variant="outline">
                  {snapshot.cloudflare.linked ? "Linked" : "Unavailable"}
                </Badge>
              </div>
              <div className="text-xs break-all">
                Quick public URL:{" "}
                {snapshot.cloudflare.quickURL || "Not observed"}
              </div>
              <div className="text-xs break-all">
                Managed hostname:{" "}
                {snapshot.cloudflare.managedHost || "Not observed"}
              </div>
              <div className="text-xs break-all">
                Managed public URL:{" "}
                {snapshot.cloudflare.managedURL || "Not observed"}
              </div>
              <p className="text-xs text-muted-foreground">
                Module linkage does not prove the public endpoint is connected.
                The Cloudflare MCP bearer credential is independent of HTTP
                loopback authentication and the Dashboard connector token.
              </p>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Cloudflare module status not observed.
            </p>
          ))}
        {id === "openai" &&
          (snapshot.openai ? (
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline">{states(snapshot.openai.enabled)}</Badge>
              <Badge variant="outline">
                {snapshot.openai.configured ? "Configured" : "Not configured"}
              </Badge>
              <Badge variant="outline">
                {snapshot.openai.connected ? "Connected" : "Not connected"}
              </Badge>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              OpenAI connection status not observed.
            </p>
          ))}
        <div className="border-t pt-3">
          <p className="mb-2 text-xs font-medium">Go-owned configuration</p>
          {settings === null ? (
            <p className="text-xs text-muted-foreground">
              Configuration snapshot unavailable.
            </p>
          ) : settings.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No transport settings exposed by this Go runtime.
            </p>
          ) : (
            <dl className="grid gap-2">
              {settings.map((setting) => (
                <div
                  key={setting.key}
                  className="flex min-w-0 items-start justify-between gap-2 text-xs"
                >
                  <dt className="min-w-0 break-words" title={setting.key}>
                    {setting.label}
                  </dt>
                  <dd className="max-w-[50%] shrink-0 text-right break-all text-muted-foreground">
                    {setting.secret
                      ? setting.configured
                        ? "Configured"
                        : "Not configured"
                      : setting.value || "Empty"}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

export function RuntimeTransportsPanel({
  binding,
}: {
  binding: IntegrationBinding
}) {
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const ready =
    connected && !!targetId && !!runId && Number.isSafeInteger(generation)
  const [revision, setRevision] = useState(0)
  const [snapshot, setSnapshot] = useState<TransportSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (!active) return
      setSnapshot(null)
      setError("")
      setLoading(ready)
    })
    if (ready)
      void readTransportSnapshot(bound)
        .then((value) => {
          if (active) setSnapshot(value)
        })
        .catch(() => {
          if (active) setError("Unable to inspect Go MCP transports")
        })
        .finally(() => {
          if (active) setLoading(false)
        })
    return () => {
      active = false
    }
  }, [bound, ready, revision])

  return (
    <section
      className="flex flex-col gap-3 p-3"
      aria-label="MCP transport management"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Independent MCP transports</h2>
          <p className="text-xs text-muted-foreground">
            Read-only Go status and transport-owned config. Manage settings in
            Configuration.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || loading}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw data-icon="inline-start" /> Refresh
        </Button>
      </div>
      {!ready && (
        <Alert>
          <AlertDescription>
            Connect a Go runtime to inspect MCP transports.
          </AlertDescription>
        </Alert>
      )}
      {loading && (
        <p role="status" className="text-xs text-muted-foreground">
          Loading transport state…
        </p>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {ready && snapshot && (
        <div className="grid gap-3 lg:grid-cols-3">
          {(["http", "cloudflare", "openai"] as const).map((id) => (
            <TransportCard key={id} id={id} snapshot={snapshot} />
          ))}
        </div>
      )}
    </section>
  )
}
