import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import {
  cancelDesktopChatGPTLogin,
  type DesktopChatGPTStatus,
  type DesktopOpenAIState,
  invokeDesktopRuntimeOperation,
} from "@/native"
import { statusTargetsSignal } from "@/runtime/status-signal"
import {
  RuntimeStatusContext,
  useRuntimeStatusSnapshot,
} from "@/runtime/status-store-context"
import { useStatusToast } from "@/shell/use-status-toast"

export function useOpenAISession({
  connected,
  targetId,
  data,
  primaryId,
  refresh,
  setActionError,
}: {
  connected: boolean
  targetId: string
  data: DesktopOpenAIState | null
  primaryId?: string
  refresh: () => void
  setActionError: Dispatch<SetStateAction<string>>
}) {
  const binding =
    connected && targetId && data?.run_id && data.target_id === targetId
      ? `${targetId}:${data.connection_generation}:${data.run_id}`
      : ""
  const [statusEntry, setStatusEntry] = useState<{
    binding: string
    value: DesktopChatGPTStatus
  } | null>(null)
  const chatGPTStatus =
    binding && statusEntry?.binding === binding ? statusEntry.value : null
  const [statusErrorEntry, setStatusErrorEntry] = useState({
    binding: "",
    message: "",
  })
  const statusError =
    binding === statusErrorEntry.binding ? statusErrorEntry.message : ""
  const [signingIn, setSigningIn] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const loginInFlight = useRef(false)
  // Every status request and mutating action shares one publication fence.
  // Old requests may finish, but cannot publish after a newer operation starts.
  const statusSequence = useRef(0)
  const autoRestore = useRef({
    incarnation: "",
    attempts: 0,
    lastAttemptAt: 0,
    suppressed: false,
  })
  const recheck = useRef<((queue?: boolean) => Promise<void>) | null>(null)
  const lastSignal = useRef({ binding: "", signal: "" })
  const store = useContext(RuntimeStatusContext)
  const canonical = useRuntimeStatusSnapshot()
  // Detailed authenticated/profile/primary state is always read from Go; the
  // canonical status only says when to read it again.
  const statusSignal = useMemo(
    () =>
      store && binding
        ? statusTargetsSignal(
            canonical,
            {
              targetId,
              runId: data?.run_id,
              generation: data?.connection_generation,
            },
            (target) =>
              target.id === "integration:chatgpt-web" ||
              target.id === "desktop:native-webviews"
          )
        : "",
    [
      store,
      binding,
      canonical,
      targetId,
      data?.run_id,
      data?.connection_generation,
    ]
  )
  const signalBound = statusSignal !== ""
  useStatusToast({
    id: "desktop-openai-sign-in",
    level: "info",
    represented: Boolean(signingIn || chatGPTStatus?.desktop_primary_attached),
    message:
      connected &&
      (signingIn ||
        (chatGPTStatus?.desktop_primary_attached &&
          !chatGPTStatus.desktop_profile_ready))
        ? "Complete sign-in in the primary Desktop WebView if prompted. The verified profile is saved automatically."
        : null,
  })
  useStatusToast({
    id: "desktop-openai-status-error",
    message: connected ? statusError : null,
  })
  useEffect(() => {
    const sequence = statusSequence
    ++sequence.current
    if (!binding) return
    let disposed = false
    let inFlight = false
    let pending = false
    // `queue` marks a signal or action that must not be lost: a request that
    // is already running schedules exactly one follow-up read.
    const checkStatus = async (queue = false) => {
      if (inFlight) {
        if (queue) pending = true
        return
      }
      inFlight = true
      const requestSequence = sequence.current
      try {
        const status =
          await invokeDesktopRuntimeOperation<DesktopChatGPTStatus>(
            "integration.chatgpt-web.status",
            undefined,
            false,
            targetId,
            data?.connection_generation,
            data?.run_id
          )
        if (!disposed && requestSequence === sequence.current) {
          setStatusEntry({ binding, value: status })
          setStatusErrorEntry({ binding, message: "" })
        }
      } catch (value) {
        if (!disposed && requestSequence === sequence.current) {
          setStatusErrorEntry({
            binding,
            message: value instanceof Error ? value.message : String(value),
          })
        }
      } finally {
        inFlight = false
        if (pending && !disposed) {
          pending = false
          void checkStatus()
        }
      }
    }
    recheck.current = checkStatus
    void checkStatus()
    return () => {
      disposed = true
      ++sequence.current
      if (recheck.current === checkStatus) recheck.current = null
    }
  }, [binding, targetId, data?.connection_generation, data?.run_id])

  useEffect(() => {
    if (!binding) return
    // A bound status store signals changes; the timer only covers lost
    // events. Without one the original short cadence remains.
    const interval = window.setInterval(
      () => void recheck.current?.(),
      signalBound ? 30000 : 5000
    )
    return () => window.clearInterval(interval)
  }, [binding, signalBound])

  useEffect(() => {
    const last = lastSignal.current
    lastSignal.current = { binding, signal: statusSignal }
    // The binding effect owns hydration for a new binding.
    if (!binding || !statusSignal || last.binding !== binding) return
    if (last.signal !== statusSignal) recheck.current?.(true)
  }, [binding, statusSignal])

  const loginEnabled = chatGPTStatus?.enabled
  const loginHostAvailable = chatGPTStatus?.desktop_host_available
  const loginGeneration = data?.connection_generation
  const loginRunId = data?.run_id
  const login = useCallback(
    async (options?: { restore?: boolean }) => {
      if (
        !connected ||
        !loginEnabled ||
        !loginHostAvailable ||
        loginInFlight.current
      )
        return
      // An explicit click re-enables automatic restore after a cancel.
      if (!options?.restore) autoRestore.current.suppressed = false
      loginInFlight.current = true
      const actionSequence = ++statusSequence.current
      setSigningIn(true)
      setActionError("")
      try {
        const status =
          await invokeDesktopRuntimeOperation<DesktopChatGPTStatus>(
            "integration.chatgpt-web.login",
            {},
            // Go requires explicit confirmation. Callers are the confirmed
            // Sign in button and the restore of an already verified profile.
            true,
            targetId,
            loginGeneration,
            loginRunId
          )
        if (actionSequence === statusSequence.current) {
          setStatusEntry({ binding, value: status })
          setStatusErrorEntry({ binding, message: "" })
          refresh()
          // The login result is not the detailed profile read; re-read it.
          recheck.current?.(true)
        }
      } catch (value) {
        if (actionSequence === statusSequence.current) {
          const message = value instanceof Error ? value.message : String(value)
          // A cancelled sign-in is an operator decision, not a failure.
          if (!/was cancelled/i.test(message)) setActionError(message)
          recheck.current?.(true)
        }
      } finally {
        loginInFlight.current = false
        setSigningIn(false)
      }
    },
    [
      connected,
      binding,
      loginEnabled,
      loginHostAvailable,
      loginGeneration,
      loginRunId,
      refresh,
      setActionError,
      targetId,
    ]
  )

  const cancelLogin = useCallback(async () => {
    setCancelling(true)
    // Stop automatic restore first so a cancelled verified restore does not
    // immediately start again.
    autoRestore.current.suppressed = true
    try {
      const cancelled = await cancelDesktopChatGPTLogin()
      if (!cancelled)
        setActionError(
          "No sign-in is running in this Desktop session. Status was refreshed."
        )
    } catch (value) {
      setActionError(value instanceof Error ? value.message : String(value))
    } finally {
      setCancelling(false)
      recheck.current?.(true)
    }
  }, [setActionError])
  // Go reports sign-in in progress even after a Desktop reload, when this
  // hook did not start it.
  const loginActive =
    signingIn || chatGPTStatus?.desktop_login_in_progress === true

  const verifiedSurfaceReady = Boolean(
    chatGPTStatus?.desktop_profile_ready &&
    (chatGPTStatus.desktop_primary_attached || primaryId)
  )
  useEffect(() => {
    // The dedicated WebView2 data directory survives a Desktop reload, but
    // the native primary surface may disappear later in the same runtime.
    // Reacquire persisted sessions with bounded backoff, never reloading a
    // live WebView or racing an in-progress login that owns the surface.
    const detached = !chatGPTStatus?.desktop_primary_attached && !primaryId
    const orphanedLogin = Boolean(
      chatGPTStatus?.desktop_primary_attached &&
      !chatGPTStatus.desktop_profile_ready &&
      chatGPTStatus.desktop_login_in_progress === false
    )
    const incarnation = `${targetId}/${data?.connection_generation}/${data?.run_id}`
    if (autoRestore.current.incarnation !== incarnation) {
      autoRestore.current = {
        incarnation,
        attempts: 0,
        lastAttemptAt: 0,
        suppressed: false,
      }
    }
    if (primaryId) {
      // A successful attachment must not consume recovery opportunities if
      // this same browser surface is released again later.
      autoRestore.current.attempts = 0
      autoRestore.current.lastAttemptAt = 0
    }
    if (
      !connected ||
      !data?.run_id ||
      data.target_id !== targetId ||
      !chatGPTStatus?.enabled ||
      !chatGPTStatus.desktop_host_available ||
      autoRestore.current.suppressed ||
      (!detached && !orphanedLogin)
    )
      return
    // An unverified profile needs an explicit user sign-in; only a verified
    // profile is restored without a click.
    if (detached && !chatGPTStatus.desktop_profile_ready) return
    let cancelled = false
    let timer: number
    const schedule = () => {
      const { attempts, lastAttemptAt } = autoRestore.current
      const backoff =
        attempts === 0
          ? 0
          : Math.min(30000, 2000 * 2 ** Math.min(attempts - 1, 4))
      const delay = Math.max(0, lastAttemptAt + backoff - Date.now())
      timer = window.setTimeout(async () => {
        if (cancelled || autoRestore.current.suppressed) return
        if (loginInFlight.current) {
          timer = window.setTimeout(schedule, 1000)
          return
        }
        autoRestore.current.attempts += 1
        autoRestore.current.lastAttemptAt = Date.now()
        await login({ restore: true })
        // Keep recovering an authenticated profile even if status polling
        // returns unchanged values after a failed native attachment.
        if (
          !cancelled &&
          !autoRestore.current.suppressed &&
          chatGPTStatus?.desktop_profile_ready
        )
          schedule()
      }, delay)
    }
    schedule()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    connected,
    data?.connection_generation,
    data?.run_id,
    data?.target_id,
    chatGPTStatus?.enabled,
    chatGPTStatus?.desktop_host_available,
    chatGPTStatus?.desktop_profile_ready,
    chatGPTStatus?.desktop_primary_attached,
    chatGPTStatus?.desktop_login_in_progress,
    login,
    primaryId,
    targetId,
  ])

  return {
    chatGPTStatus,
    statusError,
    signingIn,
    login,
    cancelLogin,
    cancelling,
    loginActive,
    verifiedSurfaceReady,
  }
}
