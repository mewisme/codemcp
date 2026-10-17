import { LoaderCircle, RefreshCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { DesktopConfirmation } from "../shell/desktop-confirmation"
import type {
  CodeGraphWorkspaceAction,
  CodeGraphWorkspaceStatus,
  WorkspaceManagementClient,
} from "./client"
import {
  codeGraphActionAllowed,
  codeGraphAvailable,
  codeGraphVerified,
} from "./codegraph-model"
import { displayError } from "./errors"

export function WorkspaceCodeGraph({
  client,
  workspaceId,
  workspacePath,
  available,
}: {
  client: WorkspaceManagementClient
  workspaceId: string
  workspacePath: string
  available: boolean
}) {
  const [path, setPath] = useState("")
  const [status, setStatus] = useState<CodeGraphWorkspaceStatus | null>(null)
  const [phase, setPhase] = useState<
    "idle" | "loading" | "working" | "verifying"
  >("idle")
  const [pending, setPending] = useState<CodeGraphWorkspaceAction | null>(null)
  const [outcome, setOutcome] = useState("")
  const [error, setError] = useState("")
  const [output, setOutput] = useState("")
  const epoch = useRef(0)
  const busy = phase !== "idle"
  const canMutate = available && !busy && status !== null

  useEffect(() => {
    const lease = epoch
    ++lease.current
    queueMicrotask(() => {
      setPath("")
      setStatus(null)
      setPending(null)
      setPhase("idle")
      setOutcome("")
      setError("")
      setOutput("")
    })
    return () => {
      ++lease.current
    }
  }, [client, workspaceId, workspacePath, available])

  const check = async () => {
    if (!available || busy) return
    const lease = ++epoch.current
    setStatus(null)
    setPhase("loading")
    setOutcome("")
    setError("")
    try {
      const fresh = await client.codeGraphStatus(workspaceId, path)
      if (lease !== epoch.current) return
      if (fresh.workspace_id !== workspaceId)
        throw new Error("CodeGraph response belongs to a different workspace")
      setStatus(fresh)
    } catch (cause) {
      if (lease === epoch.current) setError(displayError(cause))
    } finally {
      if (lease === epoch.current) setPhase("idle")
    }
  }

  const run = async (action: CodeGraphWorkspaceAction) => {
    setPending(null)
    if (
      !canMutate ||
      !codeGraphActionAllowed(status, action, workspaceId, path)
    )
      return
    const lease = ++epoch.current
    setPhase("working")
    setError("")
    setOutcome("")
    setOutput("")
    try {
      const before = await client.codeGraphStatus(workspaceId, path)
      if (lease !== epoch.current) return
      if (
        !codeGraphActionAllowed(before, action, workspaceId, path) ||
        !status ||
        before.index_state !== status.index_state ||
        before.project_path !== status.project_path ||
        before.freshness !== status.freshness
      )
        throw new Error(
          "Workspace index state changed. Refresh and review before acting."
        )
      const result = await client.codeGraphAction(action, workspaceId, path)
      if (lease !== epoch.current) return
      setPhase("verifying")
      const after = await client.codeGraphStatus(workspaceId, path)
      if (lease !== epoch.current) return
      if (
        after.workspace_id !== workspaceId ||
        after.project_path !== before.project_path
      )
        throw new Error(
          "CodeGraph status changed workspace during verification"
        )
      setStatus(after)
      setOutput(result.output ?? "")
      if (
        result.status.workspace_id !== workspaceId ||
        !codeGraphVerified(after, action, workspaceId, path)
      ) {
        setOutcome(
          `${action} acknowledged; terminal index readiness is not verified.`
        )
        return
      }
      setOutcome(
        result.skipped
          ? `${action} skipped: ${result.reason || "Go reported no index change"}`
          : `${action} completed; Go verified workspace index ${after.freshness}.`
      )
    } catch (cause) {
      if (lease === epoch.current) {
        setError(displayError(cause))
        setOutcome(
          "Operation failed or readiness remains unverified. Refresh Go status before retrying."
        )
      }
    } finally {
      if (lease === epoch.current) setPhase("idle")
    }
  }

  return (
    <section
      aria-label="Workspace CodeGraph index"
      className="flex min-w-0 flex-col gap-3"
    >
      <p className="text-xs text-muted-foreground">
        Workspace index management is separate from installing the global
        CodeGraph executable. The Go runtime owns the selected project and
        index.
      </p>
      <label className="flex flex-col gap-1 text-xs">
        Project subdirectory
        <Input
          aria-label="CodeGraph project subdirectory"
          placeholder="Workspace root (default)"
          value={path}
          disabled={busy}
          onChange={(event) => {
            ++epoch.current
            setPath(event.target.value)
            setStatus(null)
            setOutcome("")
            setError("")
            setOutput("")
          }}
        />
      </label>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={!available || busy}
          onClick={() => void check()}
        >
          <RefreshCw data-icon="inline-start" /> Inspect index
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={
            !canMutate ||
            !codeGraphActionAllowed(status, "init", workspaceId, path)
          }
          onClick={() => setPending("init")}
        >
          Initialize index
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={
            !canMutate ||
            !codeGraphActionAllowed(status, "sync", workspaceId, path)
          }
          onClick={() => setPending("sync")}
        >
          Sync index
        </Button>
      </div>
      {busy && (
        <p
          role="status"
          className="flex items-center gap-2 text-xs text-muted-foreground"
        >
          <LoaderCircle className="size-3.5 animate-spin" />
          {phase === "loading"
            ? "Inspecting CodeGraph with Go…"
            : phase === "working"
              ? "Running workspace index operation in Go…"
              : "Operation returned; verifying canonical index status…"}
        </p>
      )}
      {!available && (
        <p className="text-xs text-muted-foreground">
          This workspace is unavailable. CodeGraph actions are disabled.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs break-words text-destructive">
          {error}
        </p>
      )}
      {outcome && (
        <p role="status" className="text-xs break-words text-muted-foreground">
          {outcome}
        </p>
      )}
      {status && (
        <div className="flex min-w-0 flex-col gap-2 rounded-lg border p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">Workspace index</span>
            <StatusBadge
              tone={
                status.index_state === "indexed" && status.freshness === "fresh"
                  ? "success"
                  : "neutral"
              }
            >
              {status.index_state} · {status.freshness}
            </StatusBadge>
          </div>
          <p className="break-all text-muted-foreground">
            Workspace: {status.workspace_id}
          </p>
          <p className="break-all text-muted-foreground">
            Project: {status.project_path}
          </p>
          <p className="text-muted-foreground">
            Go executable:{" "}
            {codeGraphAvailable(status)
              ? "verified available"
              : "disabled or unverified"}{" "}
            · {status.runtime?.resolution?.source ?? "unknown"}
          </p>
          {status.dirty_reason && (
            <p className="text-muted-foreground">
              Dirty: {status.dirty_reason}
            </p>
          )}
          {status.diagnostic && (
            <p className="break-words text-muted-foreground">
              {status.diagnostic}
            </p>
          )}
          {status.last_initialized_at && (
            <p className="text-muted-foreground">
              Initialized: {status.last_initialized_at}
            </p>
          )}
          {status.last_synced_at && (
            <p className="text-muted-foreground">
              Synced: {status.last_synced_at}
            </p>
          )}
        </div>
      )}
      {output && (
        <details className="min-w-0 text-xs">
          <summary className="cursor-pointer">Go operation output</summary>
          <pre className="max-h-48 overflow-auto rounded-lg border p-2 break-all whitespace-pre-wrap">
            {output}
          </pre>
        </details>
      )}
      <DesktopConfirmation
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
        title={
          pending === "init"
            ? "Initialize workspace CodeGraph index?"
            : "Sync workspace CodeGraph index?"
        }
        description={`CodeGraph will execute against ${path.trim() || workspacePath} in workspace ${workspaceId}. This may write index files and workspace-managed configuration. Review the selected Go-owned project before continuing.`}
        confirmLabel={
          pending === "init"
            ? "Initialize workspace index"
            : "Sync workspace index"
        }
        disabled={
          !pending ||
          !canMutate ||
          !codeGraphActionAllowed(status, pending, workspaceId, path)
        }
        onConfirm={() => {
          if (pending) void run(pending)
        }}
      />
    </section>
  )
}
