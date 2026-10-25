import {
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  ServerCog,
  ShieldAlert,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { OperatorDataTable } from "@/components/display/operator-data-table"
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
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import type {
  UpstreamOAuthSession,
  UpstreamOAuthStatus,
  UpstreamServer,
  UpstreamServerStatus,
  UpstreamServerTools,
} from "@/lib/api-types"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "@/shell/page-header-actions"

import {
  emptyUpstreamForm,
  formForServer,
  formServer,
  importUpstreamJSON,
  loadUpstreamList,
  mutateUpstream,
  oauthBegin,
  oauthComplete,
  oauthLogout,
  oauthStatus,
  saveUpstream,
  type UpstreamBinding,
  type UpstreamForm,
  upstreamStatus,
  upstreamTools,
} from "./model"

type PendingAction =
  "save" | "remove" | "enable" | "disable" | "logout" | "import" | null
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Go operation failed"
const stateLabel = (status?: UpstreamServerStatus | null) =>
  status?.health ?? "not observed"

export function DesktopUpstreamPage({ binding }: { binding: UpstreamBinding }) {
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const ready =
    connected && Boolean(targetId && runId && generation !== undefined)
  const [servers, setServers] = useState<UpstreamServer[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [search, setSearch] = useState("")
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState<UpstreamForm>(emptyUpstreamForm)
  const [tab, setTab] = useState("configuration")
  const [status, setStatus] = useState<UpstreamServerStatus | null>(null)
  const [tools, setTools] = useState<UpstreamServerTools | null>(null)
  const [auth, setAuth] = useState<UpstreamOAuthStatus | null>(null)
  const [flow, setFlow] = useState<UpstreamOAuthSession | null>(null)
  const [callback, setCallback] = useState("")
  const [importing, setImporting] = useState(false)
  const [importJSON, setImportJSON] = useState("")
  const [pending, setPending] = useState<PendingAction>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [revision, setRevision] = useState(0)
  const sessionEpoch = useRef(0)
  const detailEpoch = useRef(0)
  const selected = servers.find((server) => server.id === selectedId) ?? null
  const filtered = servers.filter((server) =>
    (server.id + " " + server.name + " " + server.transport)
      .toLowerCase()
      .includes(search.trim().toLowerCase())
  )
  const refresh = useCallback(() => setRevision((current) => current + 1), [])

  useEffect(() => {
    const current = ++sessionEpoch.current
    const ref = sessionEpoch
    queueMicrotask(() => {
      if (ref.current !== current) return
      setLoading(ready)
      setFlow(null)
      setCallback("")
      setError("")
      if (!ready) {
        setServers([])
        setSelectedId("")
        setLoading(false)
      }
    })
    if (!ready) {
      return () => {
        ref.current++
      }
    }
    void loadUpstreamList(bound)
      .then((list) => {
        if (sessionEpoch.current !== current) return
        setServers(list)
        setSelectedId((old) =>
          list.some((item) => item.id === old) ? old : (list[0]?.id ?? "")
        )
        setError("")
      })
      .catch((cause) => {
        if (sessionEpoch.current !== current) return
        setServers([])
        setError(errorText(cause))
      })
      .finally(() => {
        if (sessionEpoch.current === current) setLoading(false)
      })
    return () => {
      ref.current++
    }
  }, [bound, ready, revision])

  useEffect(() => {
    const current = ++detailEpoch.current
    const ref = detailEpoch
    queueMicrotask(() => {
      if (ref.current !== current) return
      setStatus(null)
      setTools(null)
      setAuth(null)
      setFlow(null)
      setCallback("")
      setTab("configuration")
      setForm(selected ? formForServer(selected) : emptyUpstreamForm)
    })
    if (!ready || !selected || creating) return
    queueMicrotask(() => {
      if (ref.current === current) setDetailLoading(true)
    })
    void Promise.allSettled([
      upstreamStatus(bound, selected.id),
      oauthStatus(bound, selected.id),
    ])
      .then(([health, oauth]) => {
        if (detailEpoch.current !== current) return
        if (health.status === "fulfilled") setStatus(health.value)
        if (oauth.status === "fulfilled") setAuth(oauth.value)
        if (health.status === "rejected") setError(errorText(health.reason))
        else if (oauth.status === "rejected" && selected.transport === "http") {
          setError(errorText(oauth.reason))
        }
      })
      .finally(() => {
        if (detailEpoch.current === current) setDetailLoading(false)
      })
    return () => {
      ref.current++
    }
  }, [bound, ready, selected, creating, revision])

  const startCreate = () => {
    if (busy) return
    setCreating(true)
    setSelectedId("")
    setForm(emptyUpstreamForm)
    setStatus(null)
    setFlow(null)
    setError("")
    setNotice("")
    setImporting(false)
    setTab("configuration")
  }
  const pick = (server: UpstreamServer) => {
    if (busy) return
    setCreating(false)
    setImporting(false)
    setSelectedId(server.id)
    setError("")
    setNotice("")
  }
  const updateForm = <K extends keyof UpstreamForm>(
    key: K,
    value: UpstreamForm[K]
  ) => setForm((old) => ({ ...old, [key]: value }))

  const execute = async (work: () => Promise<unknown>, label: string) => {
    const session = sessionEpoch.current
    const detail = detailEpoch.current
    if (!ready || busy) return
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await work()
      if (session !== sessionEpoch.current || detail !== detailEpoch.current)
        return
      setNotice(label + " completed by Go")
      setCreating(false)
      setImporting(false)
      setImportJSON("")
      refresh()
    } catch (cause) {
      if (session === sessionEpoch.current && detail === detailEpoch.current) {
        setError(errorText(cause))
      }
    } finally {
      if (session === sessionEpoch.current) setBusy(false)
    }
  }

  const confirm = (action: PendingAction) => {
    if (!action || !ready || busy) return
    if (action === "save") {
      try {
        formServer(form, selected ?? undefined)
      } catch (cause) {
        setError(errorText(cause))
        return
      }
    }
    setPending(action)
  }
  const performPending = () => {
    const action = pending
    setPending(null)
    if (!action) return
    if (action === "save") {
      const name = creating ? "Server addition" : "Server configuration"
      void execute(
        () =>
          saveUpstream(
            bound,
            form,
            creating ? undefined : (selected ?? undefined)
          ),
        name
      )
    } else if (action === "import") {
      const value = importJSON
      setImportJSON("")
      void execute(() => importUpstreamJSON(bound, value), "Server import")
    } else if (action === "logout") {
      if (!selected) return
      setFlow(null)
      setCallback("")
      void execute(() => oauthLogout(bound, selected.id), "OAuth logout")
    } else if (selected) {
      void execute(
        () => mutateUpstream(bound, selected, action),
        action === "remove" ? "Server removal" : "Server " + action
      )
    }
  }

  const inspectHealth = () => {
    if (!selected || busy) return
    const current = detailEpoch.current
    setDetailLoading(true)
    void upstreamStatus(bound, selected.id, true)
      .then((next) => {
        if (current === detailEpoch.current) setStatus(next)
      })
      .catch((cause) => {
        if (current === detailEpoch.current) setError(errorText(cause))
      })
      .finally(() => {
        if (current === detailEpoch.current) setDetailLoading(false)
      })
  }
  const inspectTools = () => {
    if (!ready || !selected || busy || detailLoading) return
    const current = detailEpoch.current
    setDetailLoading(true)
    setTools(null)
    setError("")
    void upstreamTools(bound, selected.id, true)
      .then((next) => {
        if (current === detailEpoch.current) setTools(next)
      })
      .catch((cause) => {
        if (current === detailEpoch.current) setError(errorText(cause))
      })
      .finally(() => {
        if (current === detailEpoch.current) setDetailLoading(false)
      })
  }
  const startOAuth = async () => {
    if (
      !selected ||
      busy ||
      selected.transport !== "http" ||
      selected.auth?.type === "none"
    )
      return
    const session = sessionEpoch.current
    const detail = detailEpoch.current
    setBusy(true)
    setError("")
    setFlow(null)
    setCallback("")
    try {
      const started = await oauthBegin(bound, selected.id)
      if (session === sessionEpoch.current && detail === detailEpoch.current) {
        setFlow(started)
      }
    } catch (cause) {
      if (session === sessionEpoch.current && detail === detailEpoch.current) {
        setError(errorText(cause))
      }
    } finally {
      if (session === sessionEpoch.current) setBusy(false)
    }
  }
  const finishOAuth = async () => {
    if (!selected || !flow || !callback.trim() || busy) return
    const callbackURL = callback
    setCallback("")
    const session = sessionEpoch.current
    const detail = detailEpoch.current
    setBusy(true)
    setError("")
    try {
      const next = await oauthComplete(
        bound,
        selected.id,
        flow.session_id,
        callbackURL
      )
      if (session !== sessionEpoch.current || detail !== detailEpoch.current)
        return
      setFlow(null)
      setAuth(next)
      setNotice("OAuth authorization stored by Go")
    } catch {
      if (session === sessionEpoch.current && detail === detailEpoch.current) {
        setError(
          "OAuth callback was rejected by Go. Start a new authorization or verify the pasted callback URL."
        )
      }
    } finally {
      if (session === sessionEpoch.current) setBusy(false)
    }
  }

  const serverForm = creating || selected

  return (
    <section
      aria-label="MCP servers"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh MCP server inventory">
          <DesktopPageActionButton
            variant="ghost"
            size="sm"
            aria-label="Refresh MCP servers"
            disabled={!ready || busy || loading}
            onClick={refresh}
          >
            <RefreshCw />
            <span data-desktop-action-label>Refresh</span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
        <DesktopPageActionTooltip label="Import MCP server JSON">
          <DesktopPageActionButton
            variant="ghost"
            size="sm"
            aria-label="Import MCP server JSON"
            disabled={!ready || busy}
            onClick={() => {
              setImporting(true)
              setCreating(false)
              setSelectedId("")
              setImportJSON("")
              setError("")
            }}
          >
            <Upload />
            <span data-desktop-action-label>Import</span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
        <DesktopPageActionTooltip label="Add MCP server">
          <DesktopPageActionButton
            size="sm"
            variant="outline"
            aria-label="Add MCP server"
            disabled={!ready || busy}
            onClick={startCreate}
          >
            <Plus />
            <span data-desktop-action-label>Add server</span>
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>
      {!ready && (
        <Alert>
          <ShieldAlert />
          <AlertDescription>
            Connect to a Go runtime to manage upstream MCP servers.
          </AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive" role="alert">
          <ShieldAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(15rem,0.7fr)_minmax(0,1.3fr)]">
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="shrink-0 border-b">
            <CardTitle>
              Upstream servers <Badge variant="outline">{servers.length}</Badge>
            </CardTitle>
            <CardDescription>
              Go-managed configurations and observed connection state
            </CardDescription>
            <div className="relative">
              <Search
                aria-hidden="true"
                className="absolute top-2.5 left-2.5 size-4 text-muted-foreground"
              />
              <Input
                aria-label="Search MCP servers"
                placeholder="Search servers"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="pl-9"
              />
            </div>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <ScrollArea className="h-full min-h-0">
              <div className="flex flex-col gap-1 p-3">
                {filtered.map((server) => (
                  <Button
                    key={server.id}
                    variant={
                      selectedId === server.id && !creating && !importing
                        ? "secondary"
                        : "ghost"
                    }
                    aria-pressed={
                      selectedId === server.id && !creating && !importing
                    }
                    disabled={busy}
                    onClick={() => pick(server)}
                    className="h-auto min-w-0 justify-start gap-2 px-3 py-2 text-left"
                  >
                    <ServerCog className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="block truncate font-medium">
                        {server.name}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {server.id} · {server.transport}
                      </span>
                    </span>
                    <Badge variant="outline">
                      {server.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                    {selectedId === server.id && status && (
                      <Badge
                        variant={
                          status.health === "connected"
                            ? "secondary"
                            : "outline"
                        }
                      >
                        {status.health}
                      </Badge>
                    )}
                  </Button>
                ))}
                {!loading && filtered.length === 0 && (
                  <p className="p-4 text-xs text-muted-foreground">
                    {servers.length
                      ? "No matching servers."
                      : "No upstream MCP servers registered."}
                  </p>
                )}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="shrink-0 border-b">
            <CardTitle>
              {importing
                ? "Import a server"
                : creating
                  ? "Add MCP server"
                  : (selected?.name ?? "Select a server")}
            </CardTitle>
            <CardDescription>
              {importing
                ? "Use one validated JSON server definition."
                : creating
                  ? "Go validates transport, exposure and network policy."
                  : selected
                    ? selected.id + " · " + stateLabel(status)
                    : "Inspect configuration, discover tools and manage OAuth."}
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            {importing ? (
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-3 p-4">
                  <Label htmlFor="upstream-import">MCP server JSON</Label>
                  <Textarea
                    id="upstream-import"
                    rows={10}
                    value={importJSON}
                    placeholder='{"id":"my-server","transport":"http","url":"https://example.com/mcp","enabled":true}'
                    disabled={busy}
                    onChange={(event) => setImportJSON(event.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    Input is temporary and cleared when submitted. Import a
                    single server; Go owns validation.
                  </p>
                  <Button
                    disabled={busy || !ready || !importJSON.trim()}
                    onClick={() => confirm("import")}
                  >
                    Review import
                  </Button>
                </div>
              </ScrollArea>
            ) : serverForm ? (
              <Tabs
                className="flex h-full min-h-0 flex-col gap-0"
                value={tab}
                onValueChange={setTab}
              >
                <TabsList
                  variant="line"
                  className="w-full shrink-0 justify-start rounded-none border-b px-3"
                >
                  <TabsTrigger value="configuration">Configuration</TabsTrigger>
                  <TabsTrigger value="tools" disabled={creating}>
                    Tools
                  </TabsTrigger>
                  <TabsTrigger
                    value="oauth"
                    disabled={creating || selected?.transport !== "http"}
                  >
                    OAuth
                  </TabsTrigger>
                </TabsList>
                <TabsContent
                  value="configuration"
                  className="m-0 min-h-0 flex-1"
                >
                  <ScrollArea className="h-full">
                    <div className="flex flex-col gap-4 p-4">
                      {selected && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline">{selected.transport}</Badge>
                          <Badge variant="outline">{stateLabel(status)}</Badge>
                          <Badge variant="outline">
                            {selected.expose || "all"} exposure
                          </Badge>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy || detailLoading}
                            onClick={inspectHealth}
                          >
                            <RefreshCw /> Check health
                          </Button>
                        </div>
                      )}
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <Label htmlFor="upstream-id">Server ID</Label>
                          <Input
                            id="upstream-id"
                            value={form.id}
                            disabled={busy || !creating}
                            onChange={(event) =>
                              updateForm("id", event.target.value)
                            }
                          />
                        </div>
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <Label htmlFor="upstream-name">Name</Label>
                          <Input
                            id="upstream-name"
                            value={form.name}
                            disabled={busy}
                            onChange={(event) =>
                              updateForm("name", event.target.value)
                            }
                          />
                        </div>
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <Label>Transport</Label>
                          <Select
                            disabled={busy || !creating}
                            value={form.transport}
                            onValueChange={(value) =>
                              updateForm(
                                "transport",
                                value as UpstreamForm["transport"]
                              )
                            }
                          >
                            <SelectTrigger aria-label="Transport">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="http">HTTP</SelectItem>
                              <SelectItem value="stdio">Stdio</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <Label>Tool exposure</Label>
                          <Select
                            disabled={busy}
                            value={form.expose}
                            onValueChange={(value) =>
                              updateForm(
                                "expose",
                                value as UpstreamForm["expose"]
                              )
                            }
                          >
                            <SelectTrigger aria-label="Tool exposure">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="all">All tools</SelectItem>
                              <SelectItem value="allowlist">
                                Allowlist
                              </SelectItem>
                              <SelectItem value="meta_only">
                                Metadata only
                              </SelectItem>
                              <SelectItem value="none">None</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        {form.transport === "http" ? (
                          <>
                            <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                              <Label htmlFor="upstream-url">HTTP URL</Label>
                              {selected?.url && (
                                <p className="text-xs text-muted-foreground">
                                  Current endpoint: {selected.url} (query and
                                  credentials hidden)
                                </p>
                              )}
                              <Input
                                id="upstream-url"
                                value={form.url}
                                disabled={busy}
                                placeholder={
                                  creating
                                    ? "https://example.com/mcp"
                                    : "Leave blank to keep existing URL"
                                }
                                onChange={(event) =>
                                  updateForm("url", event.target.value)
                                }
                              />
                            </div>
                            <div className="flex min-w-0 flex-col gap-1.5">
                              <Label>Authentication</Label>
                              <Select
                                value={form.authType}
                                disabled={busy}
                                onValueChange={(value) =>
                                  updateForm(
                                    "authType",
                                    value as UpstreamForm["authType"]
                                  )
                                }
                              >
                                <SelectTrigger aria-label="Authentication">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="auto">Auto</SelectItem>
                                  <SelectItem value="oauth">OAuth</SelectItem>
                                  <SelectItem value="none">None</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="flex min-w-0 flex-col gap-1.5">
                              <Label htmlFor="upstream-scope">
                                OAuth scope
                              </Label>
                              <Input
                                id="upstream-scope"
                                value={form.scope}
                                disabled={busy}
                                onChange={(event) =>
                                  updateForm("scope", event.target.value)
                                }
                              />
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                              <Label htmlFor="upstream-command">Command</Label>
                              <Input
                                id="upstream-command"
                                value={form.command}
                                disabled={busy}
                                placeholder={
                                  creating
                                    ? "npx"
                                    : "Leave blank to preserve the Go command"
                                }
                                onChange={(event) =>
                                  updateForm("command", event.target.value)
                                }
                              />
                            </div>
                            <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                              <Label htmlFor="upstream-cwd">
                                Working directory
                              </Label>
                              <Input
                                id="upstream-cwd"
                                value={form.cwd}
                                disabled={busy}
                                onChange={(event) =>
                                  updateForm("cwd", event.target.value)
                                }
                              />
                            </div>
                          </>
                        )}
                        <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                          <Label htmlFor="upstream-prefix">Tool prefix</Label>
                          <Input
                            id="upstream-prefix"
                            value={form.toolPrefix}
                            disabled={busy}
                            onChange={(event) =>
                              updateForm("toolPrefix", event.target.value)
                            }
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            id="upstream-enabled"
                            checked={form.enabled}
                            disabled={busy}
                            onCheckedChange={(next) =>
                              updateForm("enabled", next)
                            }
                          />
                          <Label htmlFor="upstream-enabled">Enabled</Label>
                        </div>
                        {form.transport === "http" && (
                          <div className="flex items-center gap-2">
                            <Switch
                              id="upstream-private"
                              checked={form.allowPrivateNetwork}
                              disabled={busy}
                              onCheckedChange={(next) =>
                                updateForm("allowPrivateNetwork", next)
                              }
                            />
                            <Label htmlFor="upstream-private">
                              Allow private network
                            </Label>
                          </div>
                        )}
                      </div>
                      {selected && (
                        <p className="text-xs text-muted-foreground">
                          Existing arguments, environment and sensitive headers
                          stay under Go ownership and are retained during
                          configuration. Use JSON import for new advanced server
                          definitions.
                        </p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          disabled={busy || !ready}
                          onClick={() => confirm("save")}
                        >
                          {creating ? "Review addition" : "Review changes"}
                        </Button>
                        {selected && (
                          <>
                            <Button
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                confirm(selected.enabled ? "disable" : "enable")
                              }
                            >
                              {selected.enabled ? "Disable" : "Enable"}
                            </Button>
                            <Button
                              variant="destructive"
                              disabled={busy}
                              onClick={() => confirm("remove")}
                            >
                              <Trash2 /> Remove
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  </ScrollArea>
                </TabsContent>
                <TabsContent value="tools" className="m-0 min-h-0 flex-1">
                  <ScrollArea className="h-full">
                    <div className="flex flex-col gap-3 p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={inspectTools}
                          disabled={!ready || busy || detailLoading}
                        >
                          <Wrench /> Discover tools
                        </Button>
                        <Badge variant="outline">
                          {tools ? "Tools ready" : "Tools not discovered"}
                        </Badge>
                        <Badge variant="outline">
                          {tools?.tools.length ?? "Unknown"} tools
                        </Badge>
                        <Badge variant="outline">
                          {tools?.proxied_tools.length ?? "Unknown"} proxied
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {selected?.enabled
                          ? "Configured and enabled"
                          : "Configured but disabled"}
                        ;{" "}
                        {status?.connected
                          ? "Go reports a connection"
                          : "no active connection verified"}
                        . A saved server is not a verified tool catalog.
                      </p>
                      {!tools && (
                        <p className="text-sm text-muted-foreground">
                          Select Discover tools to query the Go upstream tool
                          catalog.
                        </p>
                      )}
                      {tools && tools.tools.length > 0 && (
                        <OperatorDataTable
                          rows={tools.tools}
                          getRowId={(tool) => tool.name}
                          ariaLabel="Discovered upstream tools"
                          columns={[
                            {
                              id: "title",
                              header: "Tool",
                              width: "30%",
                              sortValue: (tool) => tool.title || tool.name,
                              cell: (tool) => <span className="font-medium">{tool.title || tool.name}</span>,
                            },
                            {
                              id: "name",
                              header: "Name",
                              width: "30%",
                              sortValue: (tool) => tool.name,
                              cell: (tool) => <span className="font-mono text-muted-foreground" title={tool.name}>{tool.name}</span>,
                            },
                            {
                              id: "description",
                              header: "Description",
                              width: "40%",
                              cell: (tool) => <span title={tool.description}>{tool.description || "—"}</span>,
                            },
                          ]}
                        />
                      )}
                      {tools && tools.tools.length === 0 && (
                        <p className="text-sm text-muted-foreground">
                          Go returned no tools for this server.
                        </p>
                      )}
                      {tools && tools.proxied_tools.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <p className="text-xs font-medium">
                            Exposed proxy names
                          </p>
                          {tools.proxied_tools.map((name) => (
                            <p
                              key={name}
                              className="text-xs break-all text-muted-foreground"
                            >
                              {name}
                            </p>
                          ))}
                        </div>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>
                <TabsContent value="oauth" className="m-0 min-h-0 flex-1">
                  <ScrollArea className="h-full">
                    <div className="flex flex-col gap-4 p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <KeyRound className="size-4" />
                        <Badge variant="outline">
                          {auth?.configured
                            ? auth.expired
                              ? "Expired"
                              : "Authorized"
                            : "Not authorized"}
                        </Badge>
                        {auth?.issuer && (
                          <span className="text-xs break-all text-muted-foreground">
                            {auth.issuer}
                          </span>
                        )}
                      </div>
                      {selected?.auth?.type === "none" ? (
                        <p className="text-sm text-muted-foreground">
                          Enable Auto or OAuth authentication in server
                          configuration first.
                        </p>
                      ) : (
                        <>
                          <p className="text-sm text-muted-foreground">
                            Go generates the authorization URL and verifies the
                            complete callback. Open the authorization URL in
                            your external browser, then paste the browser
                            address-bar callback. This Desktop does not run a
                            Browser Admin OAuth listener.
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              variant="outline"
                              disabled={busy}
                              onClick={() => void startOAuth()}
                            >
                              <KeyRound /> {flow ? "Start over" : "Begin OAuth"}
                            </Button>
                            {auth?.configured && (
                              <Button
                                variant="destructive"
                                disabled={busy}
                                onClick={() => confirm("logout")}
                              >
                                Revoke OAuth
                              </Button>
                            )}
                          </div>
                          {flow && (
                            <>
                              <Label htmlFor="upstream-auth-url">
                                Authorization URL (copy into external browser)
                              </Label>
                              <Textarea
                                id="upstream-auth-url"
                                rows={3}
                                value={flow.authorization_url}
                                readOnly
                                aria-readonly
                              />
                              <p className="text-xs text-muted-foreground">
                                Authorization expires{" "}
                                {new Date(flow.expires_at).toLocaleString()}.
                              </p>
                              <Label htmlFor="upstream-callback">
                                Full callback URL
                              </Label>
                              <Input
                                id="upstream-callback"
                                type="password"
                                autoComplete="off"
                                value={callback}
                                disabled={busy}
                                onChange={(event) =>
                                  setCallback(event.target.value)
                                }
                                placeholder="Paste the callback URL from the browser address bar"
                              />
                              <Button
                                disabled={busy || !callback.trim()}
                                onClick={() => void finishOAuth()}
                              >
                                Complete OAuth with Go
                              </Button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>
              </Tabs>
            ) : (
              <div className="p-6 text-sm text-muted-foreground">
                {loading
                  ? "Loading Go upstream inventory..."
                  : "Choose a server, add one or import a JSON definition."}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Confirm{" "}
              {pending === "save"
                ? creating
                  ? "addition"
                  : "configuration"
                : pending}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending === "remove"
                ? "Remove this upstream server and reconcile Go-owned state?"
                : pending === "disable"
                  ? "Disable this upstream server and stop its active availability?"
                  : pending === "logout"
                    ? "Delete the managed OAuth credentials for this upstream?"
                    : pending === "import"
                      ? "Import the supplied single MCP server definition into Go?"
                      : "Apply this reviewed upstream change through Go's authorized operation?"}{" "}
              The connected runtime, permissions and selected server are checked
              again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={performPending}>
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
