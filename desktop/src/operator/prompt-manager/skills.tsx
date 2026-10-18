import { RefreshCw } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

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
import { invokeDesktopRuntimeOperation } from "@/native/operator"

import type { PromptBinding } from "./model"

type Skill = {
  name: string
  description: string
  scope?: string
  source: string
  path: string
  managed: boolean
  read_only: boolean
  github?: { source?: string; revision?: string }
}
type SkillInventory = { effective: boolean; skills: Skill[] }
type SkillInstallResult = { skills: { name: string }[]; revision: string }
type SkillUpdateResult = {
  skills: { name: string; changed: boolean; revision: string }[]
}
type Workspace = { id: string; path: string }
const formatError = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)
export function DesktopSkillManager({ binding }: { binding: PromptBinding }) {
  const [workspaceId, setWorkspaceId] = useState("")
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [skills, setSkills] = useState<Skill[]>([])
  const [selected, setSelected] = useState<Skill | null>(null)
  const [source, setSource] = useState("")
  const [skillName, setSkillName] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [revision, setRevision] = useState(0)
  const [pending, setPending] = useState<
    "install" | "update" | "remove" | null
  >(null)
  const [confirmedRequest, setConfirmedRequest] = useState<{
    kind: "install" | "update" | "remove"
    scope: { workspace_id: string } | { global: boolean }
    source?: string
    skill?: string
    name?: string
  } | null>(null)
  const epoch = useRef(0)
  const detailEpoch = useRef(0)
  const { targetId, generation, runId, connected } = binding
  const scope = useMemo(
    () => (workspaceId ? { workspace_id: workspaceId } : { global: true }),
    [workspaceId]
  )
  const ready =
    connected && Boolean(targetId && runId && generation !== undefined)
  const op = useCallback(
    <T,>(name: string, input: unknown, confirmed = false) => {
      if (!ready) throw new Error("Runtime binding is unavailable")
      return invokeDesktopRuntimeOperation<T>(
        name,
        input,
        confirmed,
        targetId,
        generation,
        runId
      )
    },
    [ready, targetId, generation, runId]
  )
  useEffect(() => {
    const current = ++epoch.current
    const epochRef = epoch
    detailEpoch.current++
    if (!ready) {
      queueMicrotask(() => {
        if (epoch.current === current) {
          setSkills([])
          setSelected(null)
          setError("Connect to a runtime to manage Skills")
        }
      })
      return
    }
    void Promise.all([
      op<SkillInventory>("skill.inventory.list", { scope }),
      op<Workspace[]>("workspace.list", {}),
    ])
      .then(([inventory, workspaces]) => {
        if (epoch.current !== current) return
        if (
          !inventory ||
          !Array.isArray(inventory.skills) ||
          inventory.skills.length > 2000
        )
          throw new Error("Invalid Go Skill inventory")
        setSkills(inventory.skills)
        setWorkspaces(Array.isArray(workspaces) ? workspaces : [])
        setSelected(
          (previous) =>
            inventory.skills.find((item) => item.name === previous?.name) ??
            null
        )
        setError("")
      })
      .catch((cause) => {
        if (epoch.current === current) {
          setSkills([])
          setError(formatError(cause))
        }
      })
    return () => {
      epochRef.current++
    }
  }, [ready, scope, op, revision])
  const inspect = async (item: Skill) => {
    setSelected(item)
    setError("")
    const current = ++detailEpoch.current
    const lifetime = epoch.current
    try {
      const detail = await op<Skill>("skill.inventory.info", {
        scope,
        name: item.name,
      })
      if (epoch.current !== lifetime || detailEpoch.current !== current) return
      if (
        !detail ||
        detail.name !== item.name ||
        typeof detail.source !== "string"
      )
        throw new Error("Go returned a mismatched Skill identity")
      setSelected(detail)
    } catch (cause) {
      if (epoch.current === lifetime && detailEpoch.current === current)
        setError(formatError(cause))
    }
  }
  const mutate = async (kind: "install" | "update" | "remove") => {
    const current = epoch.current
    setPending(null)
    const request = confirmedRequest
    setConfirmedRequest(null)
    setBusy(true)
    setError("")
    setNotice("")
    try {
      if (!request || request.kind !== kind)
        throw new Error("Skill review expired; review the operation again")
      const input =
        kind === "install"
          ? {
              scope: request.scope,
              source: request.source,
              skill: request.skill,
            }
          : { scope: request.scope, name: request.name }
      if (kind === "install" && !request.source)
        throw new Error("Enter a reviewed GitHub source")
      if (
        kind !== "install" &&
        (!selected ||
          !selected.managed ||
          selected.read_only ||
          selected.name !== request.name)
      )
        throw new Error("Only writable managed Skills may be changed here")
      const result = await op<
        SkillInstallResult | SkillUpdateResult | { name: string }
      >(
        kind === "install"
          ? "skill.install"
          : kind === "update"
            ? "skill.update"
            : "skill.remove",
        input,
        true
      )
      if (epoch.current !== current) return
      if (!result || typeof result !== "object")
        throw new Error("Go returned an invalid Skill mutation result")
      if (
        kind === "install" &&
        (!Array.isArray((result as SkillInstallResult).skills) ||
          !(result as SkillInstallResult).skills.some(
            (item) => item.name === request.skill
          ))
      )
        throw new Error("Go did not confirm installation of the selected Skill")
      if (
        kind === "update" &&
        (!Array.isArray((result as SkillUpdateResult).skills) ||
          !(result as SkillUpdateResult).skills.some(
            (item) => item.name === request.name
          ))
      )
        throw new Error("Go did not confirm update of the selected Skill")
      setNotice(
        "Go completed " +
          kind +
          ". The selected scope inventory will be reloaded."
      )
      setRevision((previous) => previous + 1)
    } catch (cause) {
      if (epoch.current === current) setError(formatError(cause))
    } finally {
      if (epoch.current === current) setBusy(false)
    }
  }
  return (
    <section
      aria-label="Skill Manager"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold">Skills</h2>
          <p className="text-xs text-muted-foreground">
            Go-owned inventory and managed GitHub Skills · confirmed mutations
          </p>
        </div>
        <Select
          value={workspaceId || "global"}
          onValueChange={(value) => {
            setWorkspaceId(value === "global" ? "" : value)
            setSelected(null)
          }}
        >
          <SelectTrigger
            aria-label="Skill workspace scope"
            className="w-full sm:w-64"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="global">Global Skills</SelectItem>
            {workspaces.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.path}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setRevision((value) => value + 1)}
          disabled={!ready || busy}
        >
          <RefreshCw /> Refresh
        </Button>
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(14rem,0.7fr)_minmax(0,1.3fr)]">
        <Card
          size="sm"
          className="flex min-h-0 min-w-0 flex-col gap-0 overflow-hidden"
        >
          <CardHeader className="border-b">
            <CardTitle>
              Installed Skills <Badge variant="outline">{skills.length}</Badge>
            </CardTitle>
            <CardDescription>
              Managed, local, inherited and read-only provenance from Go
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <ScrollArea className="h-full min-h-0">
              <div className="flex flex-col gap-1 p-3">
                {skills.map((item) => (
                  <Button
                    key={item.name + "|" + item.path}
                    variant={
                      selected?.name === item.name ? "secondary" : "ghost"
                    }
                    className="h-auto min-w-0 justify-start text-left"
                    onClick={() => void inspect(item)}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {item.name}
                      <span className="block truncate text-xs font-normal text-muted-foreground">
                        {item.source} · {item.managed ? "Managed" : "Local"}
                      </span>
                    </span>
                  </Button>
                ))}
                {skills.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">
                    No Skills in this scope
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
            <CardTitle>Skill inspection and management</CardTitle>
            <CardDescription>
              Review source and scope before each install, update or removal.
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 p-0">
            <ScrollArea className="h-full min-h-0">
              <div className="flex flex-col gap-4 p-4">
                {selected && (
                  <>
                    <h3 className="text-sm font-semibold">{selected.name}</h3>
                    <p className="text-sm break-words">
                      {selected.description}
                    </p>
                    <p className="text-xs break-all text-muted-foreground">
                      {selected.source} · {selected.path}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Badge variant="outline">
                        {selected.scope ||
                          (workspaceId ? "Workspace" : "Global")}
                      </Badge>
                      <Badge variant="outline">
                        {selected.managed ? "Managed" : "Unmanaged"}
                      </Badge>
                      {selected.read_only && (
                        <Badge variant="outline">Read-only</Badge>
                      )}
                    </div>
                    {selected.github && (
                      <p className="text-xs text-muted-foreground">
                        GitHub: {selected.github.source} ·{" "}
                        {selected.github.revision}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={
                          busy || !selected.managed || selected.read_only
                        }
                        onClick={() => {
                          setConfirmedRequest({
                            kind: "update",
                            scope,
                            name: selected.name,
                          })
                          setPending("update")
                        }}
                      >
                        Update managed Skill
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={
                          busy || !selected.managed || selected.read_only
                        }
                        onClick={() => {
                          setConfirmedRequest({
                            kind: "remove",
                            scope,
                            name: selected.name,
                          })
                          setPending("remove")
                        }}
                      >
                        Remove managed Skill
                      </Button>
                    </div>
                  </>
                )}
                <div className="border-t pt-3">
                  <h3 className="text-sm font-semibold">Install from GitHub</h3>
                  <p className="text-xs text-muted-foreground">
                    Go validates source and performs security assessment.
                    High-risk installs require risk review unavailable here and
                    are refused.
                  </p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="skill-source">GitHub source</Label>
                  <Input
                    id="skill-source"
                    placeholder="owner/repository"
                    value={source}
                    onChange={(event) => setSource(event.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="skill-name">Skill selector</Label>
                  <Input
                    id="skill-name"
                    placeholder="Skill name"
                    value={skillName}
                    onChange={(event) => setSkillName(event.target.value)}
                  />
                </div>
                <Button
                  size="sm"
                  disabled={
                    busy || !ready || !source.trim() || !skillName.trim()
                  }
                  onClick={() => {
                    setConfirmedRequest({
                      kind: "install",
                      scope,
                      source: source.trim(),
                      skill: skillName.trim(),
                    })
                    setPending("install")
                  }}
                >
                  Review installation
                </Button>
                <p className="text-xs text-muted-foreground">
                  Manual Skills and content editing remain under existing Go
                  authoring operations; there is no frontend filesystem
                  mutation.
                </p>
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <AlertDialog
        open={Boolean(pending)}
        onOpenChange={(open) => {
          if (!open) {
            setPending(null)
            setConfirmedRequest(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm Skill operation?</AlertDialogTitle>
            <AlertDialogDescription>
              {pending === "install"
                ? "Install selected Skill from the reviewed GitHub source in the chosen scope. Go will enforce its own risk policy."
                : "This action changes the managed Skill in the selected Go scope. Local edits or unmanaged sources are protected by Go."}
              {confirmedRequest && (
                <span className="mt-2 block break-all">
                  {confirmedRequest.kind === "install"
                    ? `${confirmedRequest.source} · ${confirmedRequest.skill}`
                    : confirmedRequest.name}{" "}
                  ·{" "}
                  {"global" in confirmedRequest.scope
                    ? "Global"
                    : confirmedRequest.scope.workspace_id}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => pending && void mutate(pending)}>
              Confirm {pending}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
