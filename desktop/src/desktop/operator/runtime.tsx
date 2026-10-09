import { useState } from "react"
import { JsonViewer } from "@/components/display/json-viewer"
import {
  AlertTriangle,
  ArrowUpCircle,
  ChevronDown,
  RefreshCw,
  Server,
  MoreHorizontal,
  CircleCheck,
  CircleAlert,
  RotateCcw,
  Square,
  Wrench,
} from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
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
import { Separator } from "@/components/ui/separator"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

import type { RuntimeTargetView } from "../native"
import {
  invokeDesktopRuntimeOperation,
  manageRuntimeTarget,
  readRuntimeTargets,
  retryRuntimeTarget,
  startRuntimeTarget,
} from "../native"
import type { DesktopShellPhase } from "../runtime-shell"

type RuntimeAction = "restart" | "down" | "update"

export function DesktopRuntimeOperatorPage({
  target,
  phase,
  generation,
  runId,
  onRefresh,
}: {
  target: RuntimeTargetView | null
  phase: DesktopShellPhase
  generation?: number
  runId?: string
  onRefresh: () => Promise<unknown> | void
}) {
  const [busy, setBusy] = useState(false)
  const [action, setAction] = useState<RuntimeAction | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [update, setUpdate] = useState<unknown>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)

  const connected = phase === "connected" && target?.active === true
  const managed = Boolean(target?.managed && !target.ownership_conflict)
  const canRestart =
    managed && target?.lifecycle_operations.includes("runtime.restart")
  const canStop =
    managed && target?.lifecycle_operations.includes("runtime.down")
  const canStart = Boolean(
    target &&
    !target.running &&
    target.lifecycle_operations.includes("runtime.up") &&
    !target.ownership_conflict
  )
  const canRetry = target?.recovery === "retry" || target?.recovery === "wait"
  const readiness = target?.readiness ?? []
  const readyCount = connected
    ? readiness.filter((part) => part.ready && part.configured).length
    : 0
  const allReady =
    connected && readiness.length > 0 && readyCount === readiness.length

  async function targetStillSelected(id: string) {
    const latest = await readRuntimeTargets()
    if (latest.active_target_id !== id && latest.selected?.target_id !== id) {
      throw new Error(
        "Selected runtime target changed. Refresh the page before applying an action."
      )
    }
  }

  async function launch() {
    if (!target || !canStart || busy) return
    setBusy(true)
    setError("")
    try {
      await startRuntimeTarget(target.target_id)
      setNotice("Runtime started. The connection is being refreshed.")
      await onRefresh()
    } catch (value) {
      setError(errorText(value))
    } finally {
      setBusy(false)
    }
  }

  async function retry() {
    if (!target || busy) return
    setBusy(true)
    setError("")
    try {
      await retryRuntimeTarget(target.target_id)
      setNotice("Target discovery and attachment were retried.")
      await onRefresh()
    } catch (value) {
      setError(errorText(value))
    } finally {
      setBusy(false)
    }
  }

  async function checkUpdate() {
    if (!target || !connected || busy) return
    setBusy(true)
    setError("")
    setUpdate(null)
    try {
      await targetStillSelected(target.target_id)
      const response = await invokeDesktopRuntimeOperation<unknown>(
        "update.check",
        {},
        false,
        target.target_id,
        generation,
        runId
      )
      setUpdate(response)
    } catch (value) {
      setError(errorText(value))
    } finally {
      setBusy(false)
    }
  }

  async function confirmAction() {
    const selected = action
    setAction(null)
    if (!target || !selected || busy || (selected === "update" && !connected))
      return
    setBusy(true)
    setError("")
    try {
      await targetStillSelected(target.target_id)
      const operation =
        selected === "restart"
          ? "runtime.restart"
          : selected === "down"
            ? "runtime.down"
            : "update.apply"
      // The active runtime still owns service lifecycle, install and update policy.
      // The confirmation is rendered here, then passed as a canonical reviewer flag.
      if (!connected && selected !== "update") {
        await manageRuntimeTarget(target.target_id, selected)
      } else {
        await invokeDesktopRuntimeOperation(
          operation,
          selected === "update"
            ? {}
            : { Scope: target.preferred_scope ?? "user" },
          true,
          target.target_id,
          generation,
          runId
        )
      }
      setNotice(
        selected === "down"
          ? "Runtime stop requested."
          : selected === "restart"
            ? "Runtime restart requested."
            : "Runtime update requested."
      )
      await onRefresh()
    } catch (value) {
      setError(errorText(value))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Card size="sm" data-runtime-management-card className="gap-0 py-0">
        <CardContent className="flex flex-col gap-0 p-3 sm:p-4">
          <div className="flex min-w-0 flex-wrap items-center gap-3 py-1">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
              <Server className="size-5" aria-hidden="true" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <h2 className="truncate text-sm font-semibold">
                {target?.name ?? "No runtime selected"}
              </h2>
              <p className="text-xs break-words text-muted-foreground">
                {target
                  ? [
                      `${target.platform} / ${target.arch}`,
                      target.runtime_version,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : "Select a target in the Desktop header"}
              </p>
            </div>
            <div
              className={`ml-auto flex items-center gap-1.5 text-xs font-medium ${connected ? "text-emerald-500" : "text-muted-foreground"}`}
              role="status"
            >
              {connected ? (
                <CircleCheck className="size-3.5" />
              ) : (
                <CircleAlert className="size-3.5" />
              )}
              <span>
                {connected ? "Ready" : (target?.state ?? "Not selected")}
              </span>
            </div>
          </div>
          <Separator className="my-3" />
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              Runtime management
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                aria-label="Refresh runtime"
                title="Refresh runtime"
                size="icon-sm"
                variant="ghost"
                onClick={() => void onRefresh()}
                disabled={busy}
              >
                <RefreshCw className="size-4" />
              </Button>
              {canStart ? (
                <Button size="sm" onClick={() => void launch()} disabled={busy}>
                  <ArrowUpCircle data-icon="inline-start" /> Start runtime
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAction("restart")}
                  disabled={!canRestart || busy}
                >
                  <RotateCcw data-icon="inline-start" /> Restart
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="outline"
                    aria-label="More runtime actions"
                    disabled={busy || !target}
                  >
                    <MoreHorizontal className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  <DropdownMenuItem
                    disabled={!canStart || busy}
                    onSelect={() => void launch()}
                  >
                    <ArrowUpCircle /> Start runtime
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!canRestart || busy}
                    onSelect={() => setAction("restart")}
                  >
                    <RotateCcw /> Restart runtime
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!canRetry || busy}
                    onSelect={() => void retry()}
                  >
                    <Wrench /> Retry attachment
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={!canStop || busy}
                    onSelect={() => setAction("down")}
                  >
                    <Square /> Stop runtime
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          {error ? (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>Runtime action failed</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {notice ? (
            <Alert>
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          ) : null}
          {target?.ownership_conflict ? (
            <Alert variant="destructive">
              <AlertDescription>
                Runtime ownership conflict: managed actions are disabled for
                this target.
              </AlertDescription>
            </Alert>
          ) : null}
          {target?.diagnostics.length ? (
            <Alert variant="destructive">
              <AlertTitle>Runtime diagnostics</AlertTitle>
              <AlertDescription>
                {target.diagnostics.map((item) => item.code).join(", ")}
              </AlertDescription>
            </Alert>
          ) : null}
          <Separator className="my-3" />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <h3 className="text-sm font-medium">Component readiness</h3>
              <p className="text-xs text-muted-foreground">
                {readiness.length
                  ? `${readyCount} of ${readiness.length} components ready`
                  : "No readiness inventory available"}
              </p>
            </div>
            {readiness.length > 0 && (
              <Badge variant={allReady ? "secondary" : "outline"}>
                {readyCount} / {readiness.length} ready
              </Badge>
            )}
          </div>
          {readiness.length ? (
            <>
              <div
                className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label="Component readiness"
                aria-valuemin={0}
                aria-valuemax={readiness.length}
                aria-valuenow={readyCount}
              >
                <div
                  className={`h-full rounded-full transition-[width] ${allReady ? "bg-emerald-500" : "bg-amber-500"}`}
                  style={{ width: `${(readyCount / readiness.length) * 100}%` }}
                />
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {[...readiness]
                  .sort(
                    (a, b) =>
                      Number(b.ready && b.configured && connected) -
                      Number(a.ready && a.configured && connected)
                  )
                  .map((part) => (
                    <div
                      key={part.id}
                      className="flex min-w-0 items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-2"
                      title={`${part.label || part.id}: ${!connected ? "Unavailable" : !part.configured ? "Not configured" : part.ready ? "Ready" : "Pending"}`}
                    >
                      {connected && part.ready && part.configured ? (
                        <CircleCheck className="size-3.5 shrink-0 text-emerald-500" />
                      ) : (
                        <CircleAlert className="size-3.5 shrink-0 text-amber-500" />
                      )}
                      <span className="min-w-0 truncate text-xs font-medium">
                        {part.label || part.id}
                      </span>
                      {(!connected || !part.ready || !part.configured) && (
                        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                          {!connected
                            ? "Unavailable"
                            : !part.configured
                              ? "Not configured"
                              : "Pending"}
                        </span>
                      )}
                    </div>
                  ))}
              </div>
              <Collapsible
                open={detailsOpen}
                onOpenChange={setDetailsOpen}
                className="mt-2"
              >
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                  >
                    {detailsOpen ? "Hide details" : "View details"}
                    <ChevronDown
                      className={`size-3.5 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
                    />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-2">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Component</TableHead>
                        <TableHead>Configuration</TableHead>
                        <TableHead className="text-right">Readiness</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {readiness.map((part) => (
                        <TableRow key={part.id}>
                          <TableCell className="font-medium break-all whitespace-normal">
                            {part.label || part.id}
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {part.configured ? "Configured" : "Not configured"}
                          </TableCell>
                          <TableCell className="text-right">
                            <Badge
                              variant={
                                connected && part.ready && part.configured
                                  ? "secondary"
                                  : "outline"
                              }
                            >
                              {!connected
                                ? "Unavailable"
                                : part.ready && part.configured
                                  ? "Ready"
                                  : "Pending"}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CollapsibleContent>
              </Collapsible>
            </>
          ) : (
            <Empty className="py-5">
              <EmptyHeader>
                <EmptyTitle>No readiness inventory</EmptyTitle>
                <EmptyDescription>
                  Connect a target to inspect runtime components.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          <Separator className="my-3" />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <h3 className="text-sm font-medium">Runtime version</h3>
              <p className="text-xs text-muted-foreground">
                Installed {target?.runtime_version || "Unknown"}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!connected || busy}
                onClick={() => void checkUpdate()}
              >
                <RefreshCw data-icon="inline-start" /> Check updates
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!connected || !managed || busy}
                onClick={() => setAction("update")}
              >
                <ArrowUpCircle data-icon="inline-start" /> Update runtime
              </Button>
            </div>
          </div>
          {update !== null && (
            <div className="mt-3">
              <JsonViewer value={update} />
            </div>
          )}
        </CardContent>
      </Card>
      <AlertDialog
        open={action !== null}
        onOpenChange={(open) => {
          if (!open) setAction(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {action === "down"
                ? "Stop managed runtime?"
                : action === "restart"
                  ? "Restart managed runtime?"
                  : "Update managed runtime?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              This command is executed through CodeMCP's canonical runtime
              lifecycle. It may interrupt Desktop sessions and active work. The
              launcher itself will not be updated.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Separator />
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={action === "down" ? "destructive" : "default"}
              onClick={() => void confirmAction()}
            >
              Confirm{" "}
              {action === "down"
                ? "stop"
                : action === "restart"
                  ? "restart"
                  : "update"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
