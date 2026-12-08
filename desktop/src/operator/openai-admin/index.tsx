import { RefreshCw } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"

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
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useRuntimeStatusSnapshot } from "@/runtime/status-store-context"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "@/shell/page-header-actions"

import {
  type BrowserStatus,
  type ChatGPTStatus,
  type DoctorSummary,
  manageTunnel,
  type OpenAIAdminBinding,
  readBrowser,
  readChatGPT,
  readManagedTunnels,
  readTunnel,
  runChatGPTAction,
  runDoctor,
  runTunnelAction,
  setTunnelCredential,
  type TunnelAdminStatus,
  type TunnelResource,
} from "./model"

type Command =
  | "browser.doctor"
  | "web.doctor"
  | "web.login"
  | "web.logout"
  | "web.logout.force"
  | "tunnel.enable"
  | "tunnel.disable"
  | "tunnel.sync"
  | "tunnel.configure"
  | "tunnel.key.remove"
  | "admin.enable"
  | "admin.disable"
  | "admin.scope"
  | "admin.verify"
  | "admin.remove"
  | "key.runtime"
  | "key.admin"
  | "resource.create"
  | "resource.update"
  | "resource.use"
  | "resource.delete"
const yes = (value: boolean | null | undefined) =>
  value == null ? "Unknown" : value ? "Yes" : "No"
const errText = (error: unknown) =>
  error instanceof Error ? error.message : "Go operation failed"

export function DesktopOpenAIAdminPage({
  binding,
}: {
  binding: OpenAIAdminBinding
}) {
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const active =
    connected && Boolean(targetId && runId && Number.isSafeInteger(generation))
  const snapshot = useRuntimeStatusSnapshot()
  const current =
    active &&
    snapshot.phase === "ready" &&
    snapshot.targetId === targetId &&
    snapshot.switchGeneration === generation &&
    snapshot.runId === runId
  const [tab, setTab] = useState("browser")
  const [browser, setBrowser] = useState<BrowserStatus | null>(null)
  const [web, setWeb] = useState<ChatGPTStatus | null>(null)
  const [tunnel, setTunnel] = useState<TunnelAdminStatus | null>(null)
  const [diagnostics, setDiagnostics] = useState<DoctorSummary | null>(null)
  const [resources, setResources] = useState<TunnelResource[] | null>(null)
  const [selectedId, setSelectedId] = useState("")
  const [credential, setCredential] = useState("")
  const [keyKind, setKeyKind] = useState<"admin" | "runtime">("admin")
  const [name, setName] = useState("")
  const [generateAck, setGenerateAck] = useState(false)
  const [description, setDescription] = useState("")
  const [runtimeId, setRuntimeId] = useState("")
  const [runtimeURL, setRuntimeURL] = useState("")
  const [runtimeOrg, setRuntimeOrg] = useState("")
  const [adminOrg, setAdminOrg] = useState("")
  const [adminWorkspace, setAdminWorkspace] = useState("")
  const [adminTenant, setAdminTenant] = useState("")
  const [pending, setPending] = useState<{
    command: Command
    id?: string
  } | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)
  const selected = resources?.find((item) => item.id === selectedId) ?? null
  const observed = (id: string) => (current ? snapshot.targets[id] : undefined)
  const refresh = () => {
    if (active && !busy) setRevision((n) => n + 1)
  }

  useEffect(() => {
    const generation = ++epoch.current
    const reference = epoch
    queueMicrotask(() => {
      if (reference.current !== generation) return
      setBrowser(null)
      setWeb(null)
      setTunnel(null)
      setResources(null)
      setSelectedId("")
      setCredential("")
      setGenerateAck(false)
      setDiagnostics(null)
      setLoading(active)
    })
    if (active) {
      void Promise.allSettled([
        readBrowser(bound),
        readChatGPT(bound),
        readTunnel(bound),
      ])
        .then(([br, cg, tn]) => {
          if (reference.current !== generation) return
          if (br.status === "fulfilled") setBrowser(br.value)
          if (cg.status === "fulfilled") setWeb(cg.value)
          if (tn.status === "fulfilled") {
            setTunnel(tn.value)
            setRuntimeId(tn.value.id)
            setRuntimeURL(tn.value.controlPlaneBaseURL)
            setRuntimeOrg(tn.value.organizationID)
            setAdminOrg(tn.value.adminScope.organization_id)
            setAdminWorkspace(tn.value.adminScope.workspace_id)
            setAdminTenant(tn.value.adminScope.tenant_id)
          }
          if ([br, cg, tn].some((item) => item.status === "rejected")) {
            setError("Some Go administration domains are unavailable")
          }
        })
        .finally(() => {
          if (reference.current === generation) setLoading(false)
        })
    }
    return () => {
      reference.current++
    }
  }, [active, bound, revision])

  const execute = async (command: Command, id?: string) => {
    if (!active || busy) return
    const generation = epoch.current
    setBusy(true)
    setError("")
    setNotice("")
    try {
      switch (command) {
        case "browser.doctor":
          setDiagnostics(await runDoctor(bound, "browser"))
          break
        case "web.doctor":
          setDiagnostics(await runDoctor(bound, "chatgpt-web"))
          break
        case "web.login":
          setWeb(await runChatGPTAction(bound, "login"))
          break
        case "web.logout.force":
          setWeb(await runChatGPTAction(bound, "logout", true))
          break
        case "web.logout":
          setWeb(await runChatGPTAction(bound, "logout"))
          break
        case "tunnel.enable":
        case "tunnel.disable":
          await runTunnelAction(
            bound,
            command === "tunnel.enable" ? "enable" : "disable"
          )
          break
        case "tunnel.sync":
          await runTunnelAction(bound, "sync")
          break
        case "tunnel.configure":
          await runTunnelAction(bound, "configure", {
            Runtime: {
              ID: runtimeId.trim(),
              ControlPlaneBaseURL: runtimeURL.trim(),
              OrganizationID: runtimeOrg.trim(),
            },
          })
          break
        case "tunnel.key.remove":
          await runTunnelAction(bound, "configure", { ClearRuntimeKey: true })
          break
        case "admin.enable":
        case "admin.disable":
          await runTunnelAction(bound, "configure", {
            AdminEnabled: command === "admin.enable",
          })
          break
        case "admin.scope":
          await runTunnelAction(bound, "configure", {
            AdminScope: {
              organization_id: adminOrg.trim(),
              workspace_id: adminWorkspace.trim(),
              tenant_id: adminTenant.trim(),
            },
          })
          break
        case "admin.verify":
          await runTunnelAction(bound, "admin.verify")
          break
        case "admin.remove":
          await runTunnelAction(bound, "admin.remove")
          break
        case "key.admin":
        case "key.runtime":
          if (!credential.trim())
            throw new Error("Enter a non-empty credential")
          {
            const oneTime = credential
            setCredential("")
            await setTunnelCredential(bound, keyKind, oneTime)
          }
          break
        case "resource.create":
          await manageTunnel(bound, "create", {
            name,
            description,
            scope: tunnel?.adminScope,
          })
          break
        case "resource.update":
          await manageTunnel(bound, "update", { id, name, description })
          break
        case "resource.use":
          await manageTunnel(bound, "use", {
            id,
            generateRuntimeKey: generateAck && !tunnel?.runtimeKeyConfigured,
          })
          break
        case "resource.delete":
          await manageTunnel(bound, "delete", { id })
          break
      }
      if (epoch.current === generation) {
        setNotice("Go completed " + command)
        if (!command.endsWith(".doctor")) setRevision((n) => n + 1)
      }
    } catch (error) {
      if (epoch.current === generation) setError(errText(error))
    } finally {
      if (epoch.current === generation) setBusy(false)
    }
  }
  const request = (command: Command, id?: string) => {
    if (!active || busy) return
    if (command.endsWith(".doctor")) void execute(command, id)
    else setPending({ command, id })
  }
  const loadResources = async () => {
    if (!active || busy) return
    const generation = epoch.current
    setBusy(true)
    setError("")
    try {
      const list = await readManagedTunnels(bound)
      if (epoch.current === generation) {
        setResources(list)
        setSelectedId((previous) =>
          list.some((item) => item.id === previous)
            ? previous
            : (list[0]?.id ?? "")
        )
      }
    } catch (error) {
      if (epoch.current === generation) setError(errText(error))
    } finally {
      if (epoch.current === generation) setBusy(false)
    }
  }
  useEffect(() => {
    queueMicrotask(() => {
      setName(selected?.name ?? "")
      setDescription(selected?.description ?? "")
    })
  }, [selected])

  return (
    <section
      aria-label="OpenAI browser and tunnel administration"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh OpenAI administration">
          <DesktopPageActionButton
            size="sm"
            variant="ghost"
            aria-label="Refresh OpenAI administration"
            disabled={!active || loading || busy}
            onClick={refresh}
          >
            <RefreshCw data-icon="inline-start" />
            <span data-desktop-action-label>Refresh</span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>
      {!active && (
        <Alert>
          <AlertDescription>
            Connect to the current Go runtime to manage OpenAI services.
          </AlertDescription>
        </Alert>
      )}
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
      <Card
        size="sm"
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden"
      >
        <CardHeader className="shrink-0 border-b">
          <CardTitle>OpenAI services</CardTitle>
          <CardDescription>
            Go browser, managed ChatGPT profile, local tunnel and remote
            resources
          </CardDescription>
          <div className="flex flex-wrap gap-2">
            {[
              "integration:browser",
              "integration:chatgpt-web",
              "service:tunnel",
            ].map((id) => (
              <Badge variant="outline" key={id}>
                {id.split(":")[1]}:{" "}
                {observed(id)?.stale === false
                  ? observed(id)?.phase
                  : "Unknown"}
              </Badge>
            ))}
            {observed("service:tunnel")?.generation ? (
              <Badge variant="secondary">
                Tunnel gen {observed("service:tunnel")?.generation}
              </Badge>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="min-h-0 flex-1 p-0">
          <Tabs
            value={tab}
            onValueChange={(v) => {
              setTab(v)
              setDiagnostics(null)
            }}
            className="flex h-full min-h-0 flex-col gap-0"
          >
            <TabsList
              variant="line"
              className="w-full shrink-0 justify-start overflow-x-auto rounded-none border-b px-3"
            >
              <TabsTrigger value="browser">Browser</TabsTrigger>
              <TabsTrigger value="web">ChatGPT Web</TabsTrigger>
              <TabsTrigger value="tunnel">Local tunnel</TabsTrigger>
              <TabsTrigger value="resources">Managed tunnels</TabsTrigger>
              <TabsTrigger value="access">Admin & keys</TabsTrigger>
            </TabsList>
            <TabsContent value="browser" className="m-0 min-h-0 flex-1">
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-4 p-4">
                  <p className="text-sm text-muted-foreground">
                    Go browser detection is independent of Rust physical WebView
                    ownership.
                  </p>
                  {loading && <Skeleton className="h-16 w-full" />}
                  {browser && (
                    <div className="grid gap-2 sm:grid-cols-3">
                      <Evidence title="State" value={browser.state} />
                      <Evidence title="Enabled" value={yes(browser.enabled)} />
                      <Evidence title="Running" value={yes(browser.running)} />
                      <Evidence
                        title="Graphical"
                        value={yes(browser.graphical)}
                      />
                      <Evidence
                        title="Family"
                        value={browser.family || "Unknown"}
                      />
                      <Evidence
                        title="Transport"
                        value={browser.transport || "Unknown"}
                      />
                    </div>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    className="self-start"
                    disabled={!active || busy}
                    onClick={() => request("browser.doctor")}
                  >
                    Run explicit browser doctor
                  </Button>
                  {diagnostics && <Diagnostics value={diagnostics} />}
                </div>
              </ScrollArea>
            </TabsContent>
            <TabsContent value="web" className="m-0 min-h-0 flex-1">
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-4 p-4">
                  {loading && <Skeleton className="h-16 w-full" />}
                  {web && (
                    <div className="grid gap-2 sm:grid-cols-3">
                      <Evidence
                        title="Go integration state"
                        value={web.state}
                      />
                      <Evidence title="Enabled" value={yes(web.enabled)} />
                      <Evidence
                        title="Authenticated"
                        value={yes(web.authenticated)}
                      />
                      <Evidence
                        title="Surface"
                        value={web.surface || "Unknown"}
                      />
                      <Evidence
                        title="Native host attached (Go)"
                        value={yes(web.desktopAvailable)}
                      />
                      <Evidence
                        title="Profile ready (Go)"
                        value={yes(web.desktopReady)}
                      />
                      <Evidence
                        title="Primary attached (Go)"
                        value={yes(web.primaryAttached)}
                      />
                      <Evidence
                        title="Runtime pending"
                        value={yes(web.pending)}
                      />
                      <Evidence
                        title="Max agents"
                        value={String(web.maxAgents)}
                      />
                    </div>
                  )}
                  <Alert>
                    <AlertDescription>
                      Go Desktop profile evidence does not verify Rust physical
                      WebView placement. Shared direct-chat sessions are not
                      managed here.
                    </AlertDescription>
                  </Alert>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy || !web?.enabled}
                      onClick={() => request("web.login")}
                    >
                      Start managed login
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy}
                      onClick={() => request("web.doctor")}
                    >
                      Run live doctor
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={!active || busy || !web?.enabled}
                      onClick={() => request("web.logout")}
                    >
                      Logout
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={!active || busy || !web?.enabled}
                      onClick={() => request("web.logout.force")}
                    >
                      Force logout
                    </Button>
                    <Button size="sm" variant="ghost" asChild>
                      <Link to="/openai">Native workspace</Link>
                    </Button>
                  </div>
                  {diagnostics && <Diagnostics value={diagnostics} />}
                </div>
              </ScrollArea>
            </TabsContent>
            <TabsContent value="tunnel" className="m-0 min-h-0 flex-1">
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-4 p-4">
                  {tunnel && (
                    <div className="grid gap-2 sm:grid-cols-3">
                      <Evidence title="Enabled" value={yes(tunnel.enabled)} />
                      <Evidence
                        title="Configured"
                        value={yes(tunnel.configured)}
                      />
                      <Evidence
                        title="Connected (local)"
                        value={yes(tunnel.connected)}
                      />
                      <Evidence
                        title="Runtime key"
                        value={yes(tunnel.runtimeKeyConfigured)}
                      />
                      <Evidence
                        title="MCP HTTP"
                        value={yes(tunnel.mcpHTTPEnabled)}
                      />
                      <Evidence
                        title="Go live ready"
                        value={
                          observed("service:tunnel")?.ready === true
                            ? "Ready"
                            : "Not proven"
                        }
                      />
                    </div>
                  )}
                  <p className="text-sm text-muted-foreground">
                    OpenAI secure MCP tunnel, separate from Cloudflare binary
                    and native ChatGPT WebViews.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy || !tunnel}
                      onClick={() =>
                        request(
                          tunnel?.enabled ? "tunnel.disable" : "tunnel.enable"
                        )
                      }
                    >
                      {tunnel?.enabled ? "Disable" : "Enable"} tunnel
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy || !tunnel?.configured}
                      onClick={() => request("tunnel.sync")}
                    >
                      Sync metadata
                    </Button>
                    <Button size="sm" variant="ghost" asChild>
                      <Link to="/runtime">Runtime controls</Link>
                    </Button>
                  </div>
                  <p className="text-sm font-medium">
                    Local tunnel configuration
                  </p>
                  <Field
                    id="runtime-tunnel-id"
                    title="Tunnel ID"
                    value={runtimeId}
                    onChange={setRuntimeId}
                  />
                  <Field
                    id="runtime-control-plane"
                    title="Control-plane URL"
                    value={runtimeURL}
                    onChange={setRuntimeURL}
                  />
                  <Field
                    id="runtime-org"
                    title="Organization ID"
                    value={runtimeOrg}
                    onChange={setRuntimeOrg}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="self-start"
                    disabled={!active || busy || !tunnel}
                    onClick={() => request("tunnel.configure")}
                  >
                    Save runtime configuration
                  </Button>
                </div>
              </ScrollArea>
            </TabsContent>
            <TabsContent value="resources" className="m-0 min-h-0 flex-1">
              <div className="grid h-full min-h-0 gap-3 p-3 lg:grid-cols-[minmax(14rem,0.8fr)_minmax(0,1.2fr)]">
                <div className="flex min-h-0 flex-col overflow-hidden rounded-md border">
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b p-3">
                    <span className="text-sm font-medium">Managed tunnels</span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy || !tunnel?.adminManage}
                      onClick={() => void loadResources()}
                    >
                      Load remote
                    </Button>
                  </div>
                  <ScrollArea className="min-h-0 flex-1">
                    <div className="flex flex-col gap-1 p-2">
                      {resources?.map((item) => (
                        <Button
                          size="sm"
                          key={item.id}
                          disabled={busy}
                          variant={
                            selectedId === item.id ? "secondary" : "ghost"
                          }
                          onClick={() => setSelectedId(item.id)}
                          aria-pressed={selectedId === item.id}
                          className="h-auto justify-start truncate"
                        >
                          {item.name}
                        </Button>
                      ))}
                      {resources === null && (
                        <p className="p-3 text-xs text-muted-foreground">
                          Remote inventory loads only on explicit request.
                        </p>
                      )}
                      {resources?.length === 0 && (
                        <p className="p-3 text-xs text-muted-foreground">
                          No resources returned.
                        </p>
                      )}
                    </div>
                  </ScrollArea>
                </div>
                <ScrollArea className="min-h-0 rounded-md border">
                  <div className="flex flex-col gap-3 p-4">
                    <p className="text-sm font-medium">
                      {selected ? "Selected resource" : "New resource"}
                    </p>
                    {selected && <Evidence title="ID" value={selected.id} />}
                    <Field
                      id="tunnel-resource-name"
                      title="Name"
                      value={name}
                      onChange={setName}
                    />
                    <Field
                      id="tunnel-resource-description"
                      title="Description"
                      value={description}
                      onChange={setDescription}
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!active || busy || !tunnel?.adminManage}
                        onClick={() => request("resource.create")}
                      >
                        Create
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          !active || busy || !tunnel?.adminManage || !selected
                        }
                        onClick={() => request("resource.update", selected?.id)}
                      >
                        Update
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          !active ||
                          busy ||
                          !tunnel?.adminManage ||
                          !selected ||
                          (!tunnel?.runtimeKeyConfigured && !generateAck)
                        }
                        onClick={() => request("resource.use", selected?.id)}
                      >
                        Use
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={
                          !active || busy || !tunnel?.adminManage || !selected
                        }
                        onClick={() => request("resource.delete", selected?.id)}
                      >
                        Delete
                      </Button>
                    </div>
                    {tunnel && !tunnel.runtimeKeyConfigured && (
                      <div className="flex items-start gap-2">
                        <Checkbox
                          id="tunnel-generate-ack"
                          checked={generateAck}
                          onCheckedChange={(value) => setGenerateAck(value === true)}
                        />
                        <Label htmlFor="tunnel-generate-ack" className="text-xs">
                          No runtime key is stored. Allow Go to generate and store
                          one with the admin key; the value never reaches this
                          window.
                        </Label>
                      </div>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Create uses the current admin scope. Use selects the
                      tunnel with the stored runtime key or, after the
                      acknowledgement above, a key generated and kept by Go.
                      Deletion can clear the local active tunnel.
                    </p>
                  </div>
                </ScrollArea>
              </div>
            </TabsContent>
            <TabsContent value="access" className="m-0 min-h-0 flex-1">
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-3 p-4">
                  {tunnel && (
                    <div className="grid gap-2 sm:grid-cols-3">
                      <Evidence
                        title="Admin enabled"
                        value={yes(tunnel.adminEnabled)}
                      />
                      <Evidence
                        title="Key configured"
                        value={yes(tunnel.adminKeyConfigured)}
                      />
                      <Evidence
                        title="Verified"
                        value={yes(tunnel.adminVerified)}
                      />
                      <Evidence
                        title="Read access"
                        value={yes(tunnel.adminRead)}
                      />
                      <Evidence
                        title="Manage access"
                        value={yes(tunnel.adminManage)}
                      />
                      <Evidence
                        title="Runtime key"
                        value={yes(tunnel.runtimeKeyConfigured)}
                      />
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy || !tunnel}
                      onClick={() =>
                        request(
                          tunnel?.adminEnabled
                            ? "admin.disable"
                            : "admin.enable"
                        )
                      }
                    >
                      {tunnel?.adminEnabled ? "Disable" : "Enable"} admin
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || busy || !tunnel?.adminKeyConfigured}
                      onClick={() => request("admin.verify")}
                    >
                      Verify admin (network)
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={!active || busy || !tunnel?.adminKeyConfigured}
                      onClick={() => request("admin.remove")}
                    >
                      Remove admin key
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={
                        !active || busy || !tunnel?.runtimeKeyConfigured
                      }
                      onClick={() => request("tunnel.key.remove")}
                    >
                      Remove runtime key
                    </Button>
                  </div>
                  <p className="text-sm font-medium">Admin scope</p>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field
                      id="tunnel-org"
                      title="Organization ID"
                      value={adminOrg}
                      onChange={setAdminOrg}
                    />
                    <Field
                      id="tunnel-workspace"
                      title="Workspace ID"
                      value={adminWorkspace}
                      onChange={setAdminWorkspace}
                    />
                    <Field
                      id="tunnel-tenant"
                      title="Tenant ID"
                      value={adminTenant}
                      onChange={setAdminTenant}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="self-start"
                    disabled={!active || busy || !tunnel}
                    onClick={() => request("admin.scope")}
                  >
                    Save scope
                  </Button>
                  <p className="text-sm font-medium">
                    Protected one-time credential
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant={keyKind === "admin" ? "secondary" : "outline"}
                      onClick={() => {
                        setCredential("")
                        setKeyKind("admin")
                      }}
                    >
                      Admin key
                    </Button>
                    <Button
                      size="sm"
                      variant={keyKind === "runtime" ? "secondary" : "outline"}
                      onClick={() => {
                        setCredential("")
                        setKeyKind("runtime")
                      }}
                    >
                      Runtime key
                    </Button>
                  </div>
                  <div className="max-w-lg space-y-1">
                    <Label htmlFor="tunnel-credential">New {keyKind} key</Label>
                    <Input
                      id="tunnel-credential"
                      type="password"
                      autoComplete="off"
                      value={credential}
                      onChange={(event) => setCredential(event.target.value)}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="self-start"
                    disabled={!active || busy || !credential.trim()}
                    onClick={() =>
                      request(keyKind === "admin" ? "key.admin" : "key.runtime")
                    }
                  >
                    Save {keyKind} key
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    Keys are passed directly through trusted Tauri shell IPC,
                    not through generic operation JSON or persisted browser
                    state.
                  </p>
                </div>
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Confirm {pending?.command ?? "operation"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.command === "web.logout.force"
                ? "Force logout interrupts active agents and browser leases and removes the CodeMCP-owned ChatGPT profile. "
                : "Go will authorize this operation. Browser sessions, managed resources and credentials can affect other clients. "}
              {pending?.id ? "Target resource: " + pending.id : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const p = pending
                setPending(null)
                if (p) void execute(p.command, p.id)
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
function Evidence({ title, value }: { title: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{title}</p>
      <p className="mt-1 text-sm font-medium break-words">{value}</p>
    </div>
  )
}
function Field({
  id,
  title,
  value,
  onChange,
}: {
  id: string
  title: string
  value: string
  onChange: (v: string) => void
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{title}</Label>
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}
function Diagnostics({ value }: { value: DoctorSummary }) {
  return (
    <div className="space-y-2 rounded-md border p-3">
      <p className="text-sm font-medium">Go checks (sanitized)</p>
      {value.checks.map((item) => (
        <p key={item.id} className="text-sm">
          {item.id}: {item.ok ? "Passed" : "Needs attention"}
        </p>
      ))}
      {value.liveVerified !== null && (
        <p className="text-sm">
          Live login verified: {yes(value.liveVerified)}
        </p>
      )}
    </div>
  )
}
