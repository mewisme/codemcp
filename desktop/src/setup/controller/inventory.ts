import { useCallback, useEffect, useRef, useState } from "react"

import type { RuntimeTargetView } from "@/native/runtime"

import type { DesktopSetupClient } from "../client"
import { chooseInitialTarget } from "../model"
import type { LauncherOnboardingState, SetupInventory } from "../types"
import { errorText } from "./errors"

export function useSetupInventory({
  client,
  deferred,
  sessionTargetId,
  onboarding,
  setOnboarding,
  setError,
  setLoading,
}: {
  client: DesktopSetupClient
  deferred: boolean
  sessionTargetId?: string
  onboarding: LauncherOnboardingState
  setOnboarding: (next: LauncherOnboardingState) => void
  setError: (message: string) => void
  setLoading: (value: boolean) => void
}) {
  const inventoryEpoch = useRef(0)
  const targetsEpoch = useRef(0)
  const [targets, setTargets] = useState<RuntimeTargetView[]>([])
  const [discoveryIssues, setDiscoveryIssues] = useState<string[]>([])
  const [inventory, setInventory] = useState<SetupInventory | null>(null)

  const invalidateInventory = useCallback(() => {
    inventoryEpoch.current += 1
  }, [])
  const invalidateTargetSnapshots = useCallback(() => {
    inventoryEpoch.current += 1
    targetsEpoch.current += 1
  }, [])

  useEffect(
    () => () => {
      inventoryEpoch.current += 1
      targetsEpoch.current += 1
    },
    []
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
        if (targetId !== saved.selected_target_id && !saved.completed) {
          nextState = await client.saveOnboarding({
            ...saved,
            selected_target_id: targetId || undefined,
          })
        } else if (targetId !== saved.selected_target_id) {
          nextState = { ...saved, selected_target_id: targetId || undefined }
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
  }, [
    client,
    deferred,
    sessionTargetId,
    inspect,
    setOnboarding,
    setError,
    setLoading,
  ])

  return {
    invalidateInventory,
    invalidateTargetSnapshots,
    targets,
    setTargets,
    discoveryIssues,
    inventory,
    setInventory,
    inspect,
    refresh,
  }
}
