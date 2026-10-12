import { useEffect, useRef, useState } from "react"
import { listen } from "@tauri-apps/api/event"

import { isDesktopRoute } from "../layout-state"
import {
  takeDesktopNavigation,
  type DesktopNavigationIntent,
} from "@/desktop/native/navigation"

type Unlisten = () => void
type Subscribe = (
  receive: (intent: DesktopNavigationIntent) => void
) => Promise<Unlisten>

const subscribeNative: Subscribe = (receive) =>
  listen<DesktopNavigationIntent>("desktop:navigate", (event) =>
    receive(event.payload)
  )

// Defense in depth: native navigation has a deliberately smaller allowlist
// than the full browser/Desktop router.
const nativeDestinations = new Set([
  "/home",
  "/runtime",
  "/agents",
  "/approvals",
  "/workspaces",
  "/activity",
  "/settings",
])

export interface DesktopNavigationOptions {
  ready: boolean
  activeTargetId?: string
  targets: readonly { target_id: string }[]
  selectTarget: (targetId: string) => Promise<boolean>
  navigate: (route: string) => void
  subscribe?: Subscribe
  take?: () => Promise<DesktopNavigationIntent | null>
}

export function useDesktopNativeNavigation({
  ready,
  activeTargetId,
  targets,
  selectTarget,
  navigate,
  subscribe = subscribeNative,
  take = takeDesktopNavigation,
}: DesktopNavigationOptions) {
  const [pending, setPending] = useState<DesktopNavigationIntent | null>(null)
  const [completionRevision, setCompletionRevision] = useState(0)
  const lastHandledId = useRef(0)
  const processingId = useRef<number | null>(null)

  useEffect(() => {
    let disposed = false
    let unlisten: Unlisten | undefined
    const receive = (intent: DesktopNavigationIntent) => {
      if (
        disposed ||
        !isDesktopRoute(intent.route) ||
        !nativeDestinations.has(intent.route)
      )
        return
      const id = intent.navigation_id ?? 0
      if (id && id <= lastHandledId.current) return
      setPending((previous) =>
        previous?.navigation_id && previous.navigation_id >= id
          ? previous
          : intent
      )
    }
    void subscribe(receive)
      .then((close) => {
        if (disposed) close()
        else unlisten = close
      })
      .catch(() => {})
    void take()
      .then((intent) => {
        if (intent) receive(intent)
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [subscribe, take])

  useEffect(() => {
    // Native startup/deep links can arrive before runtime discovery. Keep
    // navigation pending until targets become available, even while hidden.
    if (!pending || !ready) return
    const intent = pending
    const id = intent.navigation_id ?? 0
    if (id && id <= lastHandledId.current) {
      setPending(null)
      return
    }
    if (processingId.current !== null) return
    if (
      intent.target_id &&
      !targets.some((target) => target.target_id === intent.target_id)
    ) {
      return
    }
    processingId.current = id
    void (async () => {
      try {
        if (
          intent.target_id &&
          intent.target_id !== activeTargetId &&
          !(await selectTarget(intent.target_id))
        )
          return
        const params = new URLSearchParams()
        if (intent.workspace_id) params.set("workspace_id", intent.workspace_id)
        if (intent.resource_id) params.set("resource_id", intent.resource_id)
        navigate(intent.route + (params.size ? `?${params}` : ""))
      } finally {
        lastHandledId.current = Math.max(lastHandledId.current, id)
        processingId.current = null
        setPending((current) =>
          current?.navigation_id === intent.navigation_id ? null : current
        )
        setCompletionRevision((revision) => revision + 1)
      }
    })()
  }, [
    pending,
    ready,
    targets,
    activeTargetId,
    selectTarget,
    navigate,
    completionRevision,
  ])
}
