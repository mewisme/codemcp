import {
  ArrowUpCircle,
  CircleAlert,
  CircleCheck,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Server,
  Square,
  Wrench,
} from "lucide-react"

import { JsonViewer } from "@/components/display/json-viewer"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Separator } from "@/components/ui/separator"
import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { DesktopConfirmation } from "../shell/desktop-confirmation"
import { useRuntimeActions } from "./runtime-actions"
import { RuntimeReadiness } from "./runtime-readiness"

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
  const {
    busy,
    action,
    setAction,
    update,
    connected,
    managed,
    canRestart,
    canStop,
    canStart,
    canRetry,
    readiness,
    readyCount,
    allReady,
    launch,
    retry,
    checkUpdate,
    confirmAction,
  } = useRuntimeActions({ target, phase, generation, runId, onRefresh })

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
              {canStart && (
                <Button size="sm" onClick={() => void launch()} disabled={busy}>
                  <ArrowUpCircle data-icon="inline-start" /> Start runtime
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
          <Separator className="my-3" />
          <RuntimeReadiness
            readiness={readiness}
            readyCount={readyCount}
            allReady={allReady}
            connected={connected}
          />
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
      <DesktopConfirmation
        open={action !== null}
        onOpenChange={(open) => {
          if (!open) setAction(null)
        }}
        title={
          action === "down"
            ? "Stop managed runtime?"
            : action === "restart"
              ? "Restart managed runtime?"
              : "Update managed runtime?"
        }
        description="This command is executed through CodeMCP's canonical runtime lifecycle. It may interrupt Desktop sessions and active work. The launcher itself will not be updated."
        confirmLabel={`Confirm ${action === "down" ? "stop" : action === "restart" ? "restart" : "update"}`}
        destructive={action === "down"}
        onConfirm={() => void confirmAction()}
      />
    </div>
  )
}
