import { useState } from "react"
import { toast } from "sonner"

import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { RuntimeTargetView } from "@/native/runtime"
import {
  manageRuntimeTarget,
  readRuntimeTargets,
  retryRuntimeTarget,
  startRuntimeTarget,
} from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { useStatusToast } from "../shell/use-status-toast"

export type RuntimeAction = "restart" | "down" | "update"

export function useRuntimeActions({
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
  const readiness = target?.readiness ?? []
  const readyCount = connected
    ? readiness.filter((part) => part.ready && part.configured).length
    : 0
  const allReady =
    connected && readiness.length > 0 && readyCount === readiness.length

  useStatusToast({
    id: "desktop-runtime-ownership-conflict",
    message: target?.ownership_conflict
      ? "Runtime ownership conflict: managed actions are disabled for this target."
      : null,
  })
  useStatusToast({
    id: "desktop-runtime-diagnostics",
    message: target?.diagnostics.length
      ? `Runtime diagnostics: ${target.diagnostics.map((item) => item.code).join(", ")}`
      : null,
  })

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
    try {
      await startRuntimeTarget(target.target_id)
      toast.success("Runtime started. The connection is being refreshed.")
      await onRefresh()
    } catch (value) {
      toast.error("Runtime start failed", { description: errorText(value) })
    } finally {
      setBusy(false)
    }
  }

  async function retry() {
    if (!target || busy) return
    setBusy(true)
    try {
      await retryRuntimeTarget(target.target_id)
      toast.success("Target discovery and attachment were retried.")
      await onRefresh()
    } catch (value) {
      toast.error("Runtime retry failed", { description: errorText(value) })
    } finally {
      setBusy(false)
    }
  }

  async function checkUpdate() {
    if (!target || !connected || busy) return
    setBusy(true)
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
      toast.error("Update check failed", { description: errorText(value) })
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
      toast.success(
        selected === "down"
          ? "Runtime stop requested."
          : selected === "restart"
            ? "Runtime restart requested."
            : "Runtime update requested."
      )
      await onRefresh()
    } catch (value) {
      toast.error("Runtime action failed", { description: errorText(value) })
    } finally {
      setBusy(false)
    }
  }

  return {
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
  }
}

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
