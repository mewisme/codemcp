import { useCallback, useEffect, useRef, useState } from "react"

import type { SettingResult } from "@/lib/api-types"

import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopRuntimeBinding } from "../runtime-client"
import type { DesktopSetupClient } from "./client"
import {
  canReviewRuntimeSetup,
  chooseInitialTarget,
  defaultOnboardingState,
  isConfigReviewStep,
  requiredConfigReviewSteps,
  requiredSetupReady,
  setupStep,
  unsupportedConfigSections,
} from "./model"
import type {
  LauncherOnboardingState,
  OnboardingStepId,
  SetupInventory,
  SetupProgress,
} from "./types"

type PendingSetting = {
  item: SettingResult
  value: string
  action: "set" | "unset" | "rotate" | "verify"
}

type SetupSessionOptions = {
  session?: DesktopRuntimeBinding
  selectActiveTarget?: (targetId: string) => Promise<boolean>
}

function sessionKey(
  session: DesktopRuntimeBinding | undefined,
  targetId: string
) {
  return session
    ? `${session.targetId}:${session.generation ?? ""}:${session.runId ?? ""}`
    : `setup:${targetId}`
}

export function useDesktopSetupController(
  client: DesktopSetupClient,
  deferred = false,
  { session, selectActiveTarget }: SetupSessionOptions = {}
) {
  const sessionTargetId = session?.targetId
  const sessionGeneration = session?.generation
  const sessionRunId = session?.runId
  const sessionIdentity = sessionKey(session, sessionTargetId ?? "")
  const settingsEpoch = useRef(0)
  const inventoryEpoch = useRef(0)
  const targetsEpoch = useRef(0)
  const catalogAttempts = useRef(new Set<string>())
  const [onboarding, setOnboarding] = useState<LauncherOnboardingState>(
    defaultOnboardingState
  )
  const [targets, setTargets] = useState<RuntimeTargetView[]>([])
  const [discoveryIssues, setDiscoveryIssues] = useState<string[]>([])
  const [inventory, setInventory] = useState<SetupInventory | null>(null)
  const [progress, setProgress] = useState<SetupProgress[]>([])
  const [settings, setSettings] = useState<SettingResult[]>([])
  const [settingsTargetId, setSettingsTargetId] = useState("")
  const [settingsLoading, setSettingsLoading] = useState(false)
  const [settingsError, setSettingsError] = useState("")
  const [settingBusy, setSettingBusy] = useState("")
  const [pendingSettings, setPendingSettings] = useState<
    Record<string, PendingSetting>
  >({})
  const [queuedSteps, setQueuedSteps] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")

  useEffect(
    () => () => {
      settingsEpoch.current += 1
      inventoryEpoch.current += 1
      targetsEpoch.current += 1
    },
    []
  )

  useEffect(() => {
    if (deferred) return
    settingsEpoch.current += 1
    inventoryEpoch.current += 1
    catalogAttempts.current.clear()
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setSettings([])
      setSettingsTargetId("")
      setSettingsError("")
      setSettingsLoading(false)
      setSettingBusy("")
      setPendingSettings({})
    })
    return () => {
      cancelled = true
    }
  }, [deferred, sessionIdentity])

  const persist = useCallback(
    async (next: LauncherOnboardingState) => {
      const saved = await client.saveOnboarding(next)
      setOnboarding(saved)
      return saved
    },
    [client]
  )

  const inspect = useCallback(
    async (targetId: string) => {
      const epoch = ++inventoryEpoch.current
      if (!targetId) {
        setInventory(null)
        return null
      }
      const next = await client.inspect(targetId)
      if (inventoryEpoch.current === epoch) setInventory(next)
      return next
    },
    [client]
  )

  const refresh = useCallback(async () => {
    const epoch = ++targetsEpoch.current
    const snapshot = await client.targets()
    if (epoch !== targetsEpoch.current) return snapshot
    setTargets(snapshot.targets)
    setDiscoveryIssues(snapshot.issues.map((item) => item.code))
    const targetId = onboarding.selected_target_id
    if (
      targetId &&
      snapshot.targets.some((target) => target.target_id === targetId)
    )
      await inspect(targetId)
    return snapshot
  }, [client, inspect, onboarding.selected_target_id])

  const loadSettings = useCallback(
    async (targetId = onboarding.selected_target_id ?? "", retry = false) => {
      const epoch = ++settingsEpoch.current
      const key = sessionTargetId ? sessionIdentity : `setup:${targetId}`
      if (!retry && catalogAttempts.current.has(key)) return false
      catalogAttempts.current.add(key)
      const isCurrent = () => settingsEpoch.current === epoch
      if (!targetId) {
        if (isCurrent()) {
          setSettings([])
          setSettingsTargetId("")
        }
        return false
      }
      if (deferred && inventory?.target_id === targetId && inventory.settings) {
        const unsupported = unsupportedConfigSections(inventory.settings)
        if (!isCurrent()) return false
        setSettings(inventory.settings)
        setSettingsTargetId(targetId)
        const catalogError = unsupported.length
          ? "Desktop setup does not yet define a wizard scope for: " +
            unsupported.join(", ")
          : inventory.settings.length === 0
            ? "The selected runtime returned an empty canonical configuration catalog."
            : ""
        setSettingsError(catalogError)
        return catalogError === ""
      }
      const core = setupStep(inventory, "core.runtime")
      if (deferred || !core?.ready) {
        if (!isCurrent()) return false
        setSettings([])
        setSettingsTargetId("")
        if (deferred)
          setSettingsError(
            "Selected runtime does not expose its canonical configuration catalog. Update CodeMCP runtime and refresh targets."
          )
        return false
      }
      if (
        sessionTargetId !== undefined &&
        (sessionTargetId !== targetId ||
          !sessionRunId ||
          sessionGeneration === undefined)
      ) {
        if (isCurrent()) {
          setSettings([])
          setSettingsTargetId("")
          setSettingsError(
            "Select the active runtime before loading its configuration."
          )
        }
        return false
      }
      setSettingsLoading(true)
      setSettingsError("")
      try {
        const next = await client.settings()
        if (!isCurrent()) return false
        setSettings(next)
        setSettingsTargetId(targetId)
        if (next.length === 0) {
          setSettingsError(
            "The selected runtime returned an empty canonical configuration catalog."
          )
          return false
        }
        const unsupported = unsupportedConfigSections(next)
        if (unsupported.length) {
          setSettingsError(
            "Desktop setup does not yet define a wizard scope for: " +
              unsupported.join(", ")
          )
          return false
        }
        return true
      } catch (value) {
        if (!isCurrent()) return false
        setSettings([])
        setSettingsTargetId(targetId)
        setSettingsError(errorText(value))
        return false
      } finally {
        if (isCurrent()) setSettingsLoading(false)
      }
    },
    [
      client,
      deferred,
      inventory,
      onboarding.selected_target_id,
      sessionTargetId,
      sessionRunId,
      sessionGeneration,
      sessionIdentity,
    ]
  )

  useEffect(() => {
    let active = true
    const epoch = ++targetsEpoch.current
    void (async () => {
      try {
        const [saved, snapshot] = await Promise.all([
          client.readOnboarding(),
          client.targets(),
        ])
        if (!active || epoch !== targetsEpoch.current) return
        setTargets(snapshot.targets)
        setDiscoveryIssues(snapshot.issues.map((item) => item.code))
        const targetId =
          !deferred && sessionTargetId
            ? sessionTargetId
            : chooseInitialTarget(
                saved,
                snapshot.targets,
                snapshot.active_target_id
              )
        let nextState = saved
        if (targetId !== saved.selected_target_id) {
          nextState = await client.saveOnboarding({
            ...saved,
            selected_target_id: targetId || undefined,
          })
        }
        if (!active || epoch !== targetsEpoch.current) return
        setOnboarding(nextState)
        if (targetId) {
          await inspect(targetId)
        }
      } catch (value) {
        if (active) setError(errorText(value))
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
      targetsEpoch.current += 1
      inventoryEpoch.current += 1
    }
  }, [client, deferred, sessionTargetId, inspect])

  useEffect(() => {
    const targetId = onboarding.selected_target_id
    const core = setupStep(inventory, "core.runtime")
    const needsCatalog =
      deferred ||
      onboarding.completed ||
      isConfigReviewStep(onboarding.last_step)
    if (
      !targetId ||
      inventory?.target_id !== targetId ||
      (!deferred && !core?.ready) ||
      !needsCatalog ||
      settingsLoading ||
      Boolean(settingBusy) ||
      catalogAttempts.current.has(
        sessionTargetId ? sessionIdentity : `setup:${targetId}`
      ) ||
      settingsTargetId === targetId
    ) {
      return
    }
    queueMicrotask(() => {
      void loadSettings(targetId)
    })
  }, [
    inventory,
    deferred,
    loadSettings,
    onboarding.completed,
    onboarding.last_step,
    onboarding.selected_target_id,
    settingsLoading,
    settingBusy,
    settingsTargetId,
    sessionIdentity,
    sessionTargetId,
  ])

  const selectTarget = useCallback(
    async (targetId: string) => {
      if (busy || !targetId || targetId === onboarding.selected_target_id)
        return
      if (!deferred && selectActiveTarget) {
        setBusy("target")
        setError("")
        try {
          if (!(await selectActiveTarget(targetId))) {
            setError("Unable to activate the selected runtime target.")
          }
        } catch (value) {
          setError(errorText(value))
        } finally {
          setBusy("")
        }
        return
      }
      settingsEpoch.current++
      inventoryEpoch.current++
      targetsEpoch.current++
      catalogAttempts.current.clear()
      setBusy("target")
      setError("")
      setProgress([])
      setSettings([])
      setSettingsTargetId("")
      setSettingsLoading(false)
      setSettingsError("")
      setPendingSettings({})
      setQueuedSteps([])
      try {
        await persist({
          ...onboarding,
          selected_target_id: targetId,
          completed: false,
          completion_version: 0,
        })
        await inspect(targetId)
      } catch (value) {
        setError(errorText(value))
      } finally {
        setBusy("")
      }
    },
    [busy, deferred, inspect, onboarding, persist, selectActiveTarget]
  )

  const executeStep = useCallback(
    async (stepId: string) => {
      const targetId = onboarding.selected_target_id
      if (!targetId) return false
      setBusy(stepId)
      setError("")
      setProgress([])
      try {
        const result = await client.execute(targetId, stepId)
        setProgress(result.execution.progress ?? [])
        await inspect(targetId)
        const snapshot = await client.targets()
        setTargets(snapshot.targets)
        if (!result.execution.succeeded) {
          setError(
            result.execution.step.diagnostics[0]?.message ||
              result.execution.step.title + " did not complete"
          )
        }
        return result.execution.succeeded
      } catch (value) {
        setError(errorText(value))
        return false
      } finally {
        setBusy("")
      }
    },
    [client, inspect, onboarding.selected_target_id]
  )

  const verifyStep = useCallback(
    async (stepId: string) => {
      const targetId = onboarding.selected_target_id
      if (!targetId) return false
      setBusy("verify:" + stepId)
      setError("")
      try {
        const result = await client.verify(targetId, stepId)
        await inspect(targetId)
        return result.verification.verified
      } catch (value) {
        setError(errorText(value))
        return false
      } finally {
        setBusy("")
      }
    },
    [client, inspect, onboarding.selected_target_id]
  )

  const saveSetting = useCallback(
    async (
      item: SettingResult,
      value: string,
      action: "set" | "unset" | "rotate" | "verify" = "set"
    ) => {
      const targetId = onboarding.selected_target_id
      if (!targetId) return false
      if (deferred) {
        if (busy || settingBusy) return false
        setPendingSettings((previous) => ({
          ...previous,
          [item.Spec.Key]: { item, value, action },
        }))
        return true
      }
      if (
        busy ||
        settingBusy ||
        settingsLoading ||
        settingsError ||
        settingsTargetId !== targetId ||
        (sessionTargetId !== undefined &&
          (sessionTargetId !== targetId ||
            !sessionRunId ||
            sessionGeneration === undefined))
      )
        return false
      const epoch = ++settingsEpoch.current
      setSettingBusy(item.Spec.Key)
      setSettingsError("")
      try {
        await client.setSetting(item.Spec.Key, value, {
          action,
          expectedValue:
            action === "set" && !item.Spec.Secret ? item.Value : undefined,
          secretSource: item.Spec.Secret
            ? "desktop-protected-input"
            : undefined,
        })
        const next = await client.settings()
        if (epoch !== settingsEpoch.current) return false
        setSettings(next)
        setSettingsTargetId(targetId)
        const unsupported = unsupportedConfigSections(next)
        if (unsupported.length) {
          setSettingsError(
            "Desktop setup does not yet define a wizard scope for: " +
              unsupported.join(", ")
          )
          return false
        }
        return true
      } catch (value) {
        if (epoch === settingsEpoch.current) setSettingsError(errorText(value))
        return false
      } finally {
        if (epoch === settingsEpoch.current) setSettingBusy("")
      }
    },
    [
      busy,
      client,
      deferred,
      onboarding.selected_target_id,
      sessionTargetId,
      sessionRunId,
      sessionGeneration,
      settingBusy,
      settingsError,
      settingsLoading,
      settingsTargetId,
    ]
  )

  const queueStep = useCallback((stepId: string, include: boolean) => {
    setQueuedSteps((previous) =>
      include
        ? Array.from(new Set([...previous, stepId]))
        : previous.filter((value) => value !== stepId)
    )
  }, [])

  const moveTo = useCallback(
    async (current: OnboardingStepId, next: OnboardingStepId) => {
      if (
        next !== "welcome" &&
        !canReviewRuntimeSetup(
          targets.find(
            (target) => target.target_id === onboarding.selected_target_id
          )
        )
      ) {
        setError(
          "Selected runtime is not available for setup. Check its diagnostics and refresh targets."
        )
        return
      }
      const completed = onboarding.completed_ui_steps.includes(current)
        ? onboarding.completed_ui_steps
        : [...onboarding.completed_ui_steps, current]
      try {
        await persist({
          ...onboarding,
          completed_ui_steps: completed,
          last_step: next,
        })
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist, targets]
  )

  const navigateTo = useCallback(
    async (next: OnboardingStepId) => {
      if (
        next !== "welcome" &&
        !canReviewRuntimeSetup(
          targets.find(
            (target) => target.target_id === onboarding.selected_target_id
          )
        )
      ) {
        setError(
          "Selected runtime is not available for setup. Return to Welcome and refresh targets."
        )
        return
      }
      try {
        await persist({
          ...onboarding,
          last_step: next,
        })
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist, targets]
  )

  const skip = useCallback(
    async (id: string, current?: OnboardingStepId, next?: OnboardingStepId) => {
      if (
        next &&
        !canReviewRuntimeSetup(
          targets.find(
            (target) => target.target_id === onboarding.selected_target_id
          )
        )
      ) {
        setError(
          "Selected runtime is not available for setup. Refresh targets before continuing."
        )
        return
      }
      const skipped = onboarding.skipped_optional_ids.includes(id)
        ? onboarding.skipped_optional_ids
        : [...onboarding.skipped_optional_ids, id]
      const completed =
        current && !onboarding.completed_ui_steps.includes(current)
          ? [...onboarding.completed_ui_steps, current]
          : onboarding.completed_ui_steps
      try {
        await persist({
          ...onboarding,
          skipped_optional_ids: skipped,
          completed_ui_steps: completed,
          last_step: next ?? onboarding.last_step,
        })
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist, targets]
  )

  const unsupportedSections = unsupportedConfigSections(settings)
  const configCatalogReady =
    Boolean(onboarding.selected_target_id) &&
    settings.length > 0 &&
    settingsTargetId === onboarding.selected_target_id &&
    !settingsLoading &&
    !settingsError &&
    unsupportedSections.length === 0

  const complete = useCallback(async () => {
    const targetId = onboarding.selected_target_id
    if (!targetId || !inventory) return false
    if (
      !canReviewRuntimeSetup(
        targets.find((target) => target.target_id === targetId)
      )
    ) {
      setError(
        "Selected runtime is not available for setup. Refresh targets before applying."
      )
      return false
    }
    setBusy("finish")
    setError("")
    try {
      let attached = targets.some(
        (target) => target.target_id === targetId && target.active
      )
      const unreviewed = requiredConfigReviewSteps.filter(
        (step) => !onboarding.completed_ui_steps.includes(step)
      )
      if (unreviewed.length) {
        setError(
          "Review every canonical config scope before applying: " +
            unreviewed.join(", ")
        )
        return false
      }
      if (deferred) {
        if (!configCatalogReady) {
          setError("Canonical configuration catalog is not available.")
          return false
        }
        // All side effects belong to this one explicit apply action.
        for (const step of inventory.steps.filter(
          (item) => item.importance === "required" && !item.ready
        )) {
          const result = await client.execute(targetId, step.id)
          setProgress(result.execution.progress ?? [])
          if (!result.execution.succeeded) {
            setError(
              result.execution.step.diagnostics[0]?.message ||
                step.title + " could not be applied"
            )
            setInventory(await client.inspect(targetId))
            return false
          }
        }
        setInventory(await client.inspect(targetId))
        let settingsClient = client
        if (Object.keys(pendingSettings).length > 0) {
          // Setup inspection can run before the Go runtime is attached. Only
          // the native activation result (or a verified live inventory) can
          // authorize subsequent canonical configuration writes.
          const session = attached
            ? await client.targets()
            : await client.activateTarget(targetId)
          const activeId =
            "target" in session
              ? session.target.target_id
              : session.active_target_id
          if (client.withRuntimeSession) {
            if (
              activeId !== targetId ||
              session.connection.target_id !== targetId ||
              (session.connection.phase !== "connected" &&
                session.connection.phase !== "degraded") ||
              !session.connection.run_id
            ) {
              throw new Error(
                "Selected runtime session is not ready for configuration"
              )
            }
            settingsClient = client.withRuntimeSession({
              targetId,
              generation: session.switch_generation,
              runId: session.connection.run_id,
            })
          }
          attached = true
        }
        for (const pending of Object.values(pendingSettings)) {
          await settingsClient.setSetting(
            pending.item.Spec.Key,
            pending.value,
            {
              action: pending.action,
              expectedValue:
                pending.action === "set" && !pending.item.Spec.Secret
                  ? pending.item.Value
                  : undefined,
              secretSource: pending.item.Spec.Secret
                ? "desktop-protected-input"
                : undefined,
            }
          )
          setPendingSettings((previous) => {
            const next = { ...previous }
            delete next[pending.item.Spec.Key]
            return next
          })
        }
        for (const stepId of queuedSteps.filter(
          (id) => !onboarding.skipped_optional_ids.includes(id)
        )) {
          const result = await client.execute(targetId, stepId)
          if (!result.execution.succeeded) {
            setError(
              result.execution.step.diagnostics[0]?.message ||
                stepId + " could not be applied"
            )
            return false
          }
          setQueuedSteps((previous) => previous.filter((id) => id !== stepId))
        }
      }
      const required = inventory.steps.filter(
        (step) => step.importance === "required"
      )
      for (const step of required) {
        const verification = await client.verify(targetId, step.id)
        if (!verification.verification.verified) {
          const latest = await client.inspect(targetId)
          setInventory(latest)
          setError(step.title + " is not ready yet")
          return false
        }
      }
      const latest = await client.inspect(targetId)
      setInventory(latest)
      if (!requiredSetupReady(latest)) {
        setError("Required setup is not healthy yet")
        return false
      }
      let latestSettings = settings
      if (!deferred && settingsTargetId !== targetId) {
        if (!(await loadSettings(targetId))) return false
        latestSettings = await client.settings()
        setSettings(latestSettings)
        setSettingsTargetId(targetId)
      }
      const unsupported = unsupportedConfigSections(latestSettings)
      if (unsupported.length) {
        setError(
          "Desktop setup update required for config scopes: " +
            unsupported.join(", ")
        )
        return false
      }
      if (!attached) {
        if (!deferred) {
          if (!selectActiveTarget || !(await selectActiveTarget(targetId))) {
            throw new Error("Selected runtime is not active")
          }
        } else {
          await client.activateTarget(targetId)
        }
      }
      const completedUiSteps = Array.from(
        new Set([...onboarding.completed_ui_steps, "finish" as const])
      )
      await persist({
        ...onboarding,
        completed_ui_steps: completedUiSteps,
        last_step: "finish",
        completed: true,
        completion_version: 1,
      })
      setPendingSettings({})
      setQueuedSteps([])
      return true
    } catch (value) {
      setError(errorText(value))
      return false
    } finally {
      setBusy("")
    }
  }, [
    client,
    configCatalogReady,
    deferred,
    inventory,
    loadSettings,
    onboarding,
    pendingSettings,
    persist,
    settings,
    settingsTargetId,
    targets,
    queuedSteps,
    selectActiveTarget,
  ])

  return {
    onboarding,
    targets,
    discoveryIssues,
    inventory,
    progress,
    settings,
    settingsLoading,
    settingsError,
    settingBusy,
    pendingSettings,
    queuedSteps,
    unsupportedSections,
    configCatalogReady,
    loading,
    busy,
    error,
    setError,
    refresh,
    selectTarget,
    executeStep,
    verifyStep,
    loadSettings,
    saveSetting,
    queueStep,
    moveTo,
    navigateTo,
    skip,
    complete,
  }
}

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
