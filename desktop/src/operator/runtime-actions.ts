import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import {
  desktopDevRestartAvailable,
  devRestartActive,
  startDesktopDevRestart,
} from "@/native/dev-restart"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { RuntimeTargetView } from "@/native/runtime"
import {
  manageRuntimeTarget,
  readRuntimeTargets,
  retryRuntimeTarget,
  startRuntimeTarget,
} from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { useDesktopDeveloperMode } from "../lifecycle/developer-mode"
import { useStatusToast } from "../shell/use-status-toast"
import {
  projectRuntimeUpdate,
  type RuntimeUpdateInspection,
} from "./runtime-update-model"
import { useDesktopDevRestartStatus } from "./use-dev-restart-status"

export type RuntimeAction = "restart" | "dev-restart" | "down" | "update"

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
  const [actionBusy, setBusy] = useState(false)
  const [action, setAction] = useState<RuntimeAction | null>(null)
  const [update, setUpdate] = useState<RuntimeUpdateInspection | null>(null)
  const [availableDevTargetId, setAvailableDevTargetId] = useState<
    string | null
  >(null)
  const { profile: developerProfile, loaded: developerProfileLoaded } =
    useDesktopDeveloperMode()
  const { status: devRestart, refresh: refreshDevRestart } =
    useDesktopDevRestartStatus(undefined, developerProfile.enabled)
  const previousDevRestart = useRef<string | null>(null)
  const devRestartBusy = devRestartActive(devRestart.phase)
  const busy = actionBusy || devRestartBusy

  const connected = phase === "connected" && target?.active === true
  const managed = Boolean(target?.managed && !target.ownership_conflict)
  const canRestart =
    managed && target?.lifecycle_operations.includes("runtime.restart")
  const devTargetId = target?.kind === "wsl" ? target.target_id : null
  const canDevRestart =
    canRestart &&
    devTargetId !== null &&
    target?.running === true &&
    developerProfileLoaded &&
    developerProfile.enabled &&
    developerProfile.verified &&
    availableDevTargetId === devTargetId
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

  useEffect(() => {
    let current = true
    queueMicrotask(() => {
      if (current) setAvailableDevTargetId(null)
    })
    if (
      !devTargetId ||
      !developerProfileLoaded ||
      !developerProfile.enabled ||
      !developerProfile.verified
    )
      return
    const id = devTargetId
    void desktopDevRestartAvailable(id)
      .then((available) => {
        if (current) setAvailableDevTargetId(available ? id : null)
      })
      .catch(() => {
        if (current) setAvailableDevTargetId(null)
      })
    return () => {
      current = false
    }
  }, [
    devTargetId,
    developerProfileLoaded,
    developerProfile.enabled,
    developerProfile.verified,
    developerProfile.mode,
    developerProfile.distribution,
    developerProfile.source_dir,
  ])

  useEffect(() => {
    if (!developerProfile.enabled) return
    if (!devRestart.started_at || !devRestart.target_id) return
    const marker = `${devRestart.target_id}:${devRestart.started_at}`
    const previous = previousDevRestart.current
    previousDevRestart.current = `${marker}:${devRestart.phase}`
    if (!previous || !previous.startsWith(`${marker}:`)) return
    if (previous.endsWith(":completed") || previous.endsWith(":failed")) return
    if (devRestart.phase === "completed") {
      toast.success("Development runtime rebuilt and verified ready.")
      void onRefresh()
    } else if (devRestart.phase === "failed") {
      toast.error("Development runtime restart failed", {
        description: devRestart.error || devRestart.message,
      })
    }
  }, [devRestart, developerProfile.enabled, onRefresh])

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
      setUpdate(projectRuntimeUpdate(response))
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
      if (selected === "dev-restart") {
        if (!canDevRestart) return
        // Recheck native authority at execution time, not only on initial render.
        if (!(await desktopDevRestartAvailable(target.target_id))) {
          setAvailableDevTargetId(null)
          throw new Error("Native development source is no longer verified.")
        }
        await startDesktopDevRestart(target.target_id)
        await refreshDevRestart()
        toast.message("Development rebuild started", {
          description: "Desktop will track the build and runtime readiness.",
        })
        return
      }
      const operation =
        selected === "restart"
          ? "runtime.restart"
          : selected === "down"
            ? "runtime.down"
            : "update.apply"
      // The active runtime still owns service lifecycle, install and update policy.
      // The confirmation is rendered here, then passed as a canonical reviewer flag.
      if (!connected && selected !== "update") {
        const snapshot = await readRuntimeTargets()
        const inspected = snapshot.targets.find(
          (item) => item.target_id === target.target_id
        )
        if (
          !inspected ||
          inspected.state !== target.state ||
          !inspected.binary_installed
        ) {
          throw new Error(
            "Runtime target changed or has no verified executable."
          )
        }
        await manageRuntimeTarget(target.target_id, selected, {
          generation: snapshot.switch_generation,
          state: target.state,
          runId: target.running ? runId : undefined,
          confirmed: true,
        })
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
    canDevRestart,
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
