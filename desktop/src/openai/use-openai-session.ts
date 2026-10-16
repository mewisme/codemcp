import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"

import {
  type DesktopChatGPTStatus,
  type DesktopOpenAIState,
  invokeDesktopRuntimeOperation,
} from "@/native"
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
  const loginInFlight = useRef(false)
  // Every status request and mutating action shares one publication fence.
  // Old requests may finish, but cannot publish after a newer operation starts.
  const statusSequence = useRef(0)
  const autoRestore = useRef({ incarnation: "", attempts: 0, lastAttemptAt: 0 })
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
    const checkStatus = async () => {
      if (inFlight) return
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
      }
    }
    void checkStatus()
    const interval = window.setInterval(() => void checkStatus(), 5000)
    return () => {
      disposed = true
      ++sequence.current
      window.clearInterval(interval)
    }
  }, [binding, targetId, data?.connection_generation, data?.run_id])

  const loginEnabled = chatGPTStatus?.enabled
  const loginHostAvailable = chatGPTStatus?.desktop_host_available
  const loginGeneration = data?.connection_generation
  const loginRunId = data?.run_id
  const login = useCallback(async () => {
    if (
      !connected ||
      !loginEnabled ||
      !loginHostAvailable ||
      loginInFlight.current
    )
      return
    loginInFlight.current = true
    const actionSequence = ++statusSequence.current
    setSigningIn(true)
    setActionError("")
    try {
      const status = await invokeDesktopRuntimeOperation<DesktopChatGPTStatus>(
        "integration.chatgpt-web.login",
        undefined,
        false,
        targetId,
        loginGeneration,
        loginRunId
      )
      if (actionSequence === statusSequence.current) {
        setStatusEntry({ binding, value: status })
        setStatusErrorEntry({ binding, message: "" })
        refresh()
      }
    } catch (value) {
      if (actionSequence === statusSequence.current)
        setActionError(value instanceof Error ? value.message : String(value))
    } finally {
      loginInFlight.current = false
      setSigningIn(false)
    }
  }, [
    connected,
    binding,
    loginEnabled,
    loginHostAvailable,
    loginGeneration,
    loginRunId,
    refresh,
    setActionError,
    targetId,
  ])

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
      autoRestore.current = { incarnation, attempts: 0, lastAttemptAt: 0 }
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
      (!detached && !orphanedLogin)
    )
      return
    // An unverified profile may require an actual user sign-in. Open it once
    // automatically, but do not repeatedly relaunch an unfinished login.
    if (
      !chatGPTStatus.desktop_profile_ready &&
      autoRestore.current.attempts > 0
    )
      return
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
        if (cancelled) return
        if (loginInFlight.current) {
          timer = window.setTimeout(schedule, 1000)
          return
        }
        autoRestore.current.attempts += 1
        autoRestore.current.lastAttemptAt = Date.now()
        await login()
        // Keep recovering an authenticated profile even if status polling
        // returns unchanged values after a failed native attachment.
        if (!cancelled && chatGPTStatus?.desktop_profile_ready) schedule()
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

  return { chatGPTStatus, statusError, signingIn, login, verifiedSurfaceReady }
}
