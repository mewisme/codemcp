import { useState } from "react"
import {
  AlertTriangle,
  ArrowUpCircle,
  RefreshCw,
  RotateCcw,
  Square,
  Wrench,
} from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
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
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { Separator } from "@/components/ui/separator"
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
      <Card size="sm">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <CardTitle>Runtime management</CardTitle>
            <CardDescription>
              Managed runtime actions use canonical Go operations.
            </CardDescription>
          </div>
          <Badge variant={connected ? "secondary" : "outline"}>
            {target?.state ?? "Not selected"}
          </Badge>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {target ? (
            <ItemGroup>
              <Item variant="muted">
                <ItemContent>
                  <ItemTitle>{target.name}</ItemTitle>
                  <ItemDescription>
                    {target.platform} / {target.arch}
                    {target.runtime_version
                      ? ` · ${target.runtime_version}`
                      : ""}
                  </ItemDescription>
                </ItemContent>
              </Item>
            </ItemGroup>
          ) : (
            <Alert>
              <AlertDescription>
                Select a runtime target in the Desktop header to manage it.
              </AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void onRefresh()}
              disabled={busy}
            >
              <RefreshCw data-icon="inline-start" /> Refresh
            </Button>
            <Button
              size="sm"
              onClick={() => void launch()}
              disabled={!canStart || busy}
            >
              <ArrowUpCircle data-icon="inline-start" /> Start runtime
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setAction("restart")}
              disabled={!canRestart || busy}
            >
              <RotateCcw data-icon="inline-start" /> Restart
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => setAction("down")}
              disabled={!canStop || busy}
            >
              <Square data-icon="inline-start" /> Stop runtime
            </Button>
            {canRetry ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void retry()}
                disabled={busy}
              >
                <Wrench data-icon="inline-start" /> Retry attachment
              </Button>
            ) : null}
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
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Readiness</CardTitle>
          <CardDescription>
            Observed runtime components from the selected Go target.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {target?.readiness.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Component</TableHead>
                  <TableHead>Configuration</TableHead>
                  <TableHead className="text-right">Readiness</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {target.readiness.map((part) => (
                  <TableRow key={part.id}>
                    <TableCell className="min-w-0 font-medium break-all whitespace-normal">
                      {part.label || part.id}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {part.configured ? "Configured" : "Not configured"}
                    </TableCell>
                    <TableCell className="text-right">
                      <Badge variant={part.ready ? "secondary" : "outline"}>
                        {part.ready ? "Ready" : "Pending"}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <Empty className="py-8">
              <EmptyHeader>
                <EmptyTitle>No readiness inventory</EmptyTitle>
                <EmptyDescription>
                  Connect a target to inspect runtime components.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Runtime version</CardTitle>
          <CardDescription>
            Update checks and installation belong to the Go runtime, not
            Desktop.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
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
          {update !== null ? (
            <pre className="max-h-48 overflow-auto rounded-md bg-muted p-3 text-xs">
              {JSON.stringify(update, null, 2)}
            </pre>
          ) : null}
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
