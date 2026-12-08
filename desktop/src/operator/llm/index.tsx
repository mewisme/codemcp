import {
  ChevronLeft,
  ChevronRight,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { OperatorDataTable } from "@/components/display/operator-data-table"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { LLMModelCatalog, LLMProvider, LLMStatus } from "@/lib/api-types"

import {
  emptyLLMForm,
  formFromProvider,
  type LLMBinding,
  type LLMForm,
  llmInvoke,
  llmModels,
  providerConfig,
  readLLMProvider,
  readLLMProviders,
  saveProvider,
  setLLMCredential,
  setProviderModel,
  validateLLMModels,
  validateLLMStatus,
} from "./model"

const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)
const displayReadiness = (provider: LLMProvider) =>
  provider.reason || provider.readiness

export function DesktopLLMPage({ binding }: { binding: LLMBinding }) {
  const [status, setStatus] = useState<LLMStatus | null>(null)
  const [providers, setProviders] = useState<LLMProvider[]>([])
  const [detail, setDetail] = useState<LLMProvider | null>(null)
  const [selectedId, setSelectedId] = useState("")
  const [draft, setDraft] = useState<LLMForm>(emptyLLMForm)
  const [creating, setCreating] = useState(false)
  const [modelCatalog, setModelCatalog] = useState<LLMModelCatalog | null>(null)
  const [modelSearch, setModelSearch] = useState("")
  const [modelOffset, setModelOffset] = useState(0)
  const [modelRefresh, setModelRefresh] = useState(false)
  const [modelCheckAccess, setModelCheckAccess] = useState(false)
  const [modelLoading, setModelLoading] = useState(false)
  const [credential, setCredential] = useState("")
  const [credentialEnabled, setCredentialEnabled] = useState(false)
  const [ollamaMode, setOllamaMode] = useState("local")
  const [tab, setTab] = useState("configure")
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [removePending, setRemovePending] = useState(false)
  const [clearPending, setClearPending] = useState(false)
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)
  const modelsEpoch = useRef(0)
  const detailEpoch = useRef(0)
  const { targetId, generation, runId, connected } = binding
  const bound = useMemo(
    () => ({ targetId, generation, runId, connected }),
    [targetId, generation, runId, connected]
  )
  const ready =
    connected && Boolean(targetId && runId && generation !== undefined)
  const selected = detail?.id === selectedId ? detail : null
  const refresh = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    const current = ++epoch.current
    const ref = epoch
    if (!ready) {
      queueMicrotask(() => {
        if (ref.current === current) {
          setStatus(null)
          setProviders([])
          setDetail(null)
          setSelectedId("")
          setCredential("")
          setError("Connect to a Go runtime to manage LLM providers")
        }
      })
      return
    }
    queueMicrotask(() => {
      if (ref.current === current) setLoading(true)
    })
    void Promise.all([
      llmInvoke<LLMStatus>(bound, "llm.status").then(validateLLMStatus),
      readLLMProviders(bound),
    ])
      .then(([next, inventory]) => {
        if (ref.current !== current) return
        setStatus(next)
        setProviders(inventory)
        setSelectedId((old) =>
          inventory.some((item) => item.id === old)
            ? old
            : inventory.find((item) => item.id === next.active_provider)?.id ||
              inventory[0]?.id ||
              ""
        )
        setError("")
      })
      .catch((cause) => {
        if (ref.current === current) {
          setStatus(null)
          setProviders([])
          setDetail(null)
          setError(errorText(cause))
        }
      })
      .finally(() => {
        if (ref.current === current) setLoading(false)
      })
    return () => {
      ref.current++
    }
  }, [bound, ready, revision])

  useEffect(() => {
    const current = ++detailEpoch.current
    if (
      !ready ||
      !selectedId ||
      creating ||
      !providers.some((item) => item.id === selectedId)
    ) {
      queueMicrotask(() => {
        if (detailEpoch.current === current) setDetail(null)
      })
      return
    }
    void readLLMProvider(bound, selectedId)
      .then((value) => {
        if (detailEpoch.current === current) setDetail(value)
      })
      .catch((cause) => {
        if (detailEpoch.current === current) {
          setDetail(null)
          setError(errorText(cause))
        }
      })
    const epoch = detailEpoch
    return () => {
      epoch.current++
    }
  }, [bound, ready, selectedId, creating, providers])

  useEffect(() => {
    const item = selected
    queueMicrotask(() => {
      setDraft(item ? formFromProvider(item) : emptyLLMForm)
      if (item?.id === "ollama")
        setOllamaMode(
          item.base_url === "https://ollama.com/v1" ? "cloud" : "local"
        )
      setCredential("")
      setCredentialEnabled(false)
    })
  }, [selectedId, selected])

  useEffect(() => {
    queueMicrotask(() => {
      setModelSearch("")
      setModelOffset(0)
      setModelCatalog(null)
      setModelCheckAccess(false)
      setTab("configure")
    })
  }, [selectedId])

  useEffect(() => {
    const current = ++modelsEpoch.current
    const ref = modelsEpoch
    if (!ready || !selectedId || creating) return
    const timeout = window.setTimeout(
      () => {
        setModelLoading(true)
        void llmModels(bound, selectedId, {
          search: modelSearch.trim(),
          offset: modelOffset,
          limit: 35,
          refresh: modelRefresh,
          check_access: modelCheckAccess,
        })
          .then((value) => validateLLMModels(value, selectedId))
          .then((value) => {
            if (ref.current === current) {
              setModelCatalog(value)
              setError("")
            }
          })
          .catch((cause) => {
            if (ref.current === current) {
              setModelCatalog(null)
              setError(errorText(cause))
            }
          })
          .finally(() => {
            if (ref.current === current) {
              setModelLoading(false)
              setModelRefresh(false)
            }
          })
      },
      modelSearch ? 250 : 0
    )
    return () => {
      ref.current++
      window.clearTimeout(timeout)
    }
  }, [
    bound,
    selectedId,
    modelSearch,
    modelOffset,
    modelRefresh,
    modelCheckAccess,
    ready,
    creating,
    revision,
  ])

  const select = (id: string) => {
    if (busy) return
    setCreating(false)
    setSelectedId(id)
    setError("")
    setNotice("")
  }
  const beginCreate = () => {
    if (busy) return
    setCreating(true)
    setSelectedId("")
    setDraft(emptyLLMForm)
    setModelCatalog(null)
    setCredential("")
    setCredentialEnabled(false)
    setError("")
    setNotice("")
    setTab("configure")
  }
  const run = async (
    label: string,
    task: () => Promise<unknown>,
    onSuccess?: () => void
  ) => {
    if (!ready || busy) return
    const current = epoch.current
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await task()
      if (current !== epoch.current) return
      setNotice(label + " completed by Go")
      onSuccess?.()
      refresh()
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause))
    } finally {
      if (current === epoch.current) setBusy(false)
    }
  }
  const save = () => {
    try {
      providerConfig(draft)
    } catch (cause) {
      setError(errorText(cause))
      return
    }
    void run(
      creating ? "Add provider" : "Configure provider",
      () => saveProvider(bound, draft, creating ? "add" : "configure"),
      () => {
        setCreating(false)
        setSelectedId(draft.id.trim())
      }
    )
  }
  const selectModel = (id: string) => {
    if (!selected) return
    void run("Model selection", () => setProviderModel(bound, selected.id, id))
  }
  const credentialSave = () => {
    if (!selected || !credential.trim()) return
    const value = credential
    setCredential("")
    setCredentialEnabled(false)
    void run("Credential update", () =>
      setLLMCredential(bound, selected.id, value)
    )
  }
  const credentialClear = () => {
    if (!selected) return
    setClearPending(false)
    void run("Credential removal", () =>
      llmInvoke(
        bound,
        "llm.provider.credential.clear",
        { id: selected.id },
        true
      )
    )
  }
  const remove = () => {
    if (!selected || selected.core) return
    setRemovePending(false)
    void run(
      "Remove provider",
      () => llmInvoke(bound, "llm.provider.remove", { id: selected.id }, true),
      () => {
        setSelectedId("")
        setCreating(false)
      }
    )
  }
  const configFields = (name: keyof LLMForm, value: string) =>
    setDraft((old) => ({ ...old, [name]: value }))
  return (
    <section
      aria-label="LLM providers"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold">LLM providers</h2>
          <p className="text-xs text-muted-foreground">
            Conventional Go providers, discoverable models and managed
            credentials
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!ready || loading || busy}
          onClick={refresh}
        >
          <RefreshCw /> Refresh
        </Button>
        <Button size="sm" disabled={!ready || busy} onClick={beginCreate}>
          <Plus /> Add provider
        </Button>
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(15rem,0.7fr)_minmax(0,1.3fr)]">
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="border-b">
            <CardTitle>
              Providers <Badge variant="outline">{providers.length}</Badge>
            </CardTitle>
            <CardDescription>
              Selected: {status?.active_provider || "none"} · Go runtime
              inventory
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <ScrollArea className="h-full min-h-0">
              <div className="flex flex-col gap-1 p-3">
                {providers.map((provider) => (
                  <Button
                    key={provider.id}
                    variant={
                      selectedId === provider.id && !creating
                        ? "secondary"
                        : "ghost"
                    }
                    aria-pressed={selectedId === provider.id && !creating}
                    disabled={busy}
                    onClick={() => select(provider.id)}
                    className="h-auto min-w-0 justify-start gap-2 px-3 py-2 text-left"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {provider.name}
                      <span className="block truncate text-xs font-normal text-muted-foreground">
                        {provider.id} · {provider.model || "No model"}
                      </span>
                    </span>
                    {provider.selected && <Badge>Active</Badge>}
                    {provider.configured ? (
                      <Badge variant="outline">Ready to probe</Badge>
                    ) : (
                      <Badge variant="outline">Configure</Badge>
                    )}
                  </Button>
                ))}
                {!loading && !providers.length && (
                  <p className="p-4 text-xs text-muted-foreground">
                    No conventional providers available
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
          <CardHeader className="border-b">
            <CardTitle>
              {creating
                ? "Add conventional provider"
                : selected?.name || "Select a provider"}
            </CardTitle>
            <CardDescription>
              {selected
                ? displayReadiness(selected)
                : "Go owns all provider changes and validation"}
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            {creating || selected ? (
              <Tabs
                value={tab}
                onValueChange={setTab}
                className="flex h-full min-h-0 flex-col gap-0"
              >
                <TabsList
                  variant="line"
                  className="w-full shrink-0 justify-start rounded-none border-b px-3"
                  aria-label="LLM management sections"
                >
                  <TabsTrigger value="configure">Configuration</TabsTrigger>
                  <TabsTrigger value="models" disabled={creating}>
                    Models
                  </TabsTrigger>
                  <TabsTrigger value="credentials" disabled={creating}>
                    Credentials
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="configure" className="m-0 min-h-0 flex-1">
                  <ScrollArea className="h-full min-h-0">
                    <div className="flex flex-col gap-4 p-4">
                      {selected && (
                        <div className="flex flex-wrap gap-2">
                          <Badge variant="outline">
                            Provider type: {selected.core ? "core" : "custom"}
                          </Badge>
                          <Badge variant="outline">
                            Protocol: {selected.protocol}
                          </Badge>
                          <Badge variant="outline">
                            Health: {selected.readiness}
                          </Badge>
                          <Badge variant="outline">
                            Credential:{" "}
                            {selected.credential.configured
                              ? "configured"
                              : "none"}
                          </Badge>
                        </div>
                      )}
                      {selected && !creating && (
                        <div className="flex flex-wrap gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || selected.selected}
                            aria-describedby={
                              busy || selected.selected
                                ? "llm-use-provider-reason"
                                : undefined
                            }
                            onClick={() =>
                              void run("Select provider", () =>
                                llmInvoke(bound, "llm.provider.select", {
                                  id: selected.id,
                                })
                              )
                            }
                          >
                            Use provider
                          </Button>
                          {(busy || selected.selected) && (
                            <p
                              id="llm-use-provider-reason"
                              className="w-full text-xs text-muted-foreground"
                            >
                              {busy
                                ? "Wait for the current operation to finish."
                                : "This is already the active provider."}
                            </p>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void run("Probe", () =>
                                llmInvoke(bound, "llm.provider.probe", {
                                  id: selected.id,
                                })
                              )
                            }
                          >
                            Probe readiness
                          </Button>
                          {!selected.core && (
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={busy || selected.selected}
                              onClick={() => setRemovePending(true)}
                            >
                              <Trash2 /> Remove provider
                            </Button>
                          )}
                        </div>
                      )}
                      {(creating || !selected?.core) && (
                        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                          {(["id", "name", "base_url", "model"] as const).map(
                            (key) => (
                              <div
                                className={
                                  key === "base_url"
                                    ? "space-y-1 sm:col-span-2"
                                    : "space-y-1"
                                }
                                key={key}
                              >
                                <Label htmlFor={"llm-" + key}>
                                  {key === "base_url"
                                    ? "Base URL"
                                    : key === "id"
                                      ? "Provider ID"
                                      : key === "model"
                                        ? "Default model"
                                        : "Name"}
                                </Label>
                                <Input
                                  id={"llm-" + key}
                                  value={draft[key]}
                                  disabled={busy || (!creating && key === "id")}
                                  placeholder={
                                    key === "base_url"
                                      ? "https://api.example.com/v1"
                                      : undefined
                                  }
                                  onChange={(event) =>
                                    configFields(key, event.target.value)
                                  }
                                />
                              </div>
                            )
                          )}
                          {(
                            ["protocol", "auth_mode", "discovery"] as const
                          ).map((key) => (
                            <div className="space-y-1" key={key}>
                              <Label htmlFor={"llm-" + key}>
                                {key === "auth_mode"
                                  ? "Authentication"
                                  : key === "discovery"
                                    ? "Discovery"
                                    : "Protocol"}
                              </Label>
                              <Select
                                value={draft[key]}
                                onValueChange={(value) =>
                                  configFields(key, value)
                                }
                                disabled={busy}
                              >
                                <SelectTrigger id={"llm-" + key}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {(key === "protocol"
                                    ? ["openai", "anthropic"]
                                    : key === "auth_mode"
                                      ? ["none", "bearer", "x-api-key"]
                                      : ["none", "openai-models", "ollama-tags"]
                                  ).map((value) => (
                                    <SelectItem value={value} key={value}>
                                      {value}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          ))}
                        </div>
                      )}
                      {creating || !selected?.core ? (
                        <Button size="sm" disabled={busy} onClick={save}>
                          {creating ? "Create provider" : "Save configuration"}
                        </Button>
                      ) : (
                        <div className="flex flex-col gap-3">
                          <p className="text-xs text-muted-foreground">
                            Core provider endpoint and protocol are managed by
                            Go. Change the model separately.
                          </p>
                          <Label htmlFor="llm-core-model">
                            Core provider model
                          </Label>
                          <Input
                            id="llm-core-model"
                            value={draft.model}
                            onChange={(event) =>
                              configFields("model", event.target.value)
                            }
                            disabled={busy}
                          />
                          <Button
                            size="sm"
                            onClick={() => selectModel(draft.model)}
                            disabled={busy || !draft.model.trim()}
                            aria-describedby={
                              busy || !draft.model.trim()
                                ? "llm-set-model-reason"
                                : undefined
                            }
                          >
                            Set model
                          </Button>
                          {(busy || !draft.model.trim()) && (
                            <p
                              id="llm-set-model-reason"
                              className="text-xs text-muted-foreground"
                            >
                              {busy
                                ? "Wait for the current operation to finish."
                                : "Enter a model name to enable Set model."}
                            </p>
                          )}
                          {selected.id === "ollama" && (
                            <div className="flex flex-col gap-2 border-t pt-3">
                              <Label>Ollama connection mode</Label>
                              <Select
                                value={ollamaMode}
                                onValueChange={setOllamaMode}
                              >
                                <SelectTrigger aria-label="Ollama mode">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {["local", "cloud"].map((item) => (
                                    <SelectItem key={item} value={item}>
                                      {item}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  void run("Ollama mode", () =>
                                    llmInvoke(bound, "llm.provider.configure", {
                                      id: "ollama",
                                      ollama_mode: ollamaMode,
                                    })
                                  )
                                }
                                disabled={busy}
                              >
                                Set Ollama mode
                              </Button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>
                <TabsContent
                  value="models"
                  className="m-0 flex min-h-0 flex-1 flex-col gap-2 p-3"
                >
                  <div className="flex items-center gap-2">
                    <Search className="size-4 shrink-0 text-muted-foreground" />
                    <Input
                      aria-label="Search models"
                      placeholder="Search provider models…"
                      value={modelSearch}
                      onChange={(event) => {
                        setModelSearch(event.target.value)
                        setModelOffset(0)
                      }}
                    />
                    <Button
                      size="icon-sm"
                      variant="outline"
                      aria-label="Refresh models"
                      onClick={() => setModelRefresh(true)}
                    >
                      <RefreshCw />
                    </Button>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox
                      aria-label="Check model access through Go"
                      checked={modelCheckAccess}
                      disabled={modelLoading}
                      onCheckedChange={(value) =>
                        setModelCheckAccess(value === true)
                      }
                    />
                    Check model access through Go (may issue provider requests)
                  </label>
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {modelLoading
                        ? "Loading models…"
                        : modelCatalog
                          ? `${modelCatalog.matched} matching models`
                          : "No model catalog loaded"}
                    </span>
                    <span>Provider: {selectedId}</span>
                  </div>
                  <OperatorDataTable
                    rows={modelCatalog?.models ?? []}
                    getRowId={(model) => model.id}
                    ariaLabel="Provider models"
                    emptyMessage={
                      modelLoading
                        ? "Loading models…"
                        : "No models returned. Check provider discovery, credentials or connection."
                    }
                    columns={[
                      {
                        id: "name",
                        header: "Model",
                        width: "35%",
                        sortValue: (model) => model.name || model.id,
                        cell: (model) => (
                          <span
                            className="font-medium"
                            title={model.name || model.id}
                          >
                            {model.name || model.id}
                          </span>
                        ),
                      },
                      {
                        id: "id",
                        header: "ID",
                        width: "30%",
                        sortValue: (model) => model.id,
                        cell: (model) => (
                          <span
                            className="font-mono text-muted-foreground"
                            title={model.id}
                          >
                            {model.id}
                          </span>
                        ),
                      },
                      {
                        id: "context",
                        header: "Context",
                        sortValue: (model) => model.context_length,
                        cell: (model) =>
                          model.context_length?.toLocaleString() ?? "—",
                      },
                      {
                        id: "access",
                        header: "Access",
                        cell: (model) =>
                          modelCatalog?.model_access?.[model.id]?.state ??
                          "Not checked",
                      },
                      {
                        id: "action",
                        header: "Action",
                        cell: (model) =>
                          selected?.model === model.id ? (
                            <Badge>Selected</Badge>
                          ) : (
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={busy}
                              onClick={() => selectModel(model.id)}
                            >
                              Use model
                            </Button>
                          ),
                      },
                    ]}
                  />
                  <div className="flex shrink-0 items-center justify-between border-t pt-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={modelOffset === 0 || modelLoading}
                      onClick={() => setModelOffset((v) => Math.max(0, v - 35))}
                    >
                      <ChevronLeft /> Previous
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      {modelOffset + 1}–
                      {modelOffset + (modelCatalog?.returned ?? 0)}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!modelCatalog?.has_more || modelLoading}
                      onClick={() => setModelOffset((v) => v + 35)}
                    >
                      Next <ChevronRight />
                    </Button>
                  </div>
                </TabsContent>
                <TabsContent value="credentials" className="m-0 min-h-0 flex-1">
                  <ScrollArea className="h-full min-h-0">
                    <div className="flex flex-col gap-4 p-4">
                      <div className="rounded-lg border p-3">
                        <p className="text-sm font-medium">
                          <KeyRound className="mr-1 inline size-4" />
                          Managed secret state
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          Stored only in the Go-managed secret store. No raw key
                          is returned or retained in Desktop preferences.
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Badge variant="outline">
                            {selected?.credential.configured
                              ? "Configured"
                              : "Not configured"}
                          </Badge>
                          {selected?.credential.configured && (
                            <Badge variant="outline">Masked</Badge>
                          )}
                        </div>
                        {selected?.credential.configured && (
                          <p className="mt-2 text-xs break-all text-muted-foreground">
                            {selected.credential.preview}
                          </p>
                        )}
                      </div>
                      {!credentialEnabled ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setCredentialEnabled(true)}
                        >
                          Enter new API key
                        </Button>
                      ) : (
                        <div className="space-y-2">
                          <Label htmlFor="llm-secret-once">
                            One-time API key
                          </Label>
                          <Input
                            id="llm-secret-once"
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={credential}
                            onChange={(event) =>
                              setCredential(event.target.value)
                            }
                            placeholder="Credential is never displayed again"
                          />
                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              disabled={busy || !credential.trim()}
                              onClick={credentialSave}
                            >
                              Store credential securely
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setCredential("")
                                setCredentialEnabled(false)
                              }}
                            >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      )}
                      {selected?.credential.configured && (
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          onClick={() => setClearPending(true)}
                        >
                          Clear managed credential
                        </Button>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>
              </Tabs>
            ) : (
              <p className="p-5 text-sm text-muted-foreground">
                Choose a provider or create a conventional OpenAI-compatible /
                Anthropic-compatible provider.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
      {error && (
        <p role="alert" className="text-sm break-words text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <AlertDialog open={removePending} onOpenChange={setRemovePending}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove custom provider?</AlertDialogTitle>
            <AlertDialogDescription>
              Delete {selected?.name} and its Go-managed credentials. The active
              or core provider cannot be removed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove}>
              Remove provider
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={clearPending} onOpenChange={setClearPending}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear managed API key?</AlertDialogTitle>
            <AlertDialogDescription>
              The credential for {selected?.name} will be removed from Go secure
              storage. Provider configuration remains.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={credentialClear}>
              Clear credential
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
