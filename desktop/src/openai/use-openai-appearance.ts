import { useEffect, useRef, useState } from "react"

import { useTheme } from "@/components/layout/theme-provider"
import {
  type DesktopChatGPTStatus,
  type DesktopOpenAIState,
  setDesktopSurfaceAppearance,
  setDesktopSurfaceCanvasEffect,
  setDesktopSurfaceCanvasWallpaper,
} from "@/native"
import { useDesktopCanvasWallpaper } from "@/presentation/native-wallpaper"
import { useDesktopPresentation } from "@/presentation/state"
import {
  resolveWebViewCanvasEffect,
  shouldSyncCanvasToWebView,
} from "@/presentation/webview-effect-sync"

import { useManagedAgentSurfacePresentation } from "./openai-managed-surface-presentation"

export function useOpenAIAppearance({
  connected,
  primaryId,
  data,
  targetId,
  chatGPTStatus,
  primaryRevealNonce,
}: {
  connected: boolean
  primaryId?: string
  data: DesktopOpenAIState | null
  targetId: string
  chatGPTStatus: DesktopChatGPTStatus | null
  primaryRevealNonce: number
}) {
  const { theme } = useTheme()
  const {
    preferences,
    effectiveEffect,
    active: canvasEffectActive,
  } = useDesktopPresentation()
  // Only Canvas needs opt-in; prefers-color-scheme is always synchronized,
  // irrespective of both Desktop display mode and this setting.
  const syncCanvas = shouldSyncCanvasToWebView(preferences)
  const canvasWallpaper = useDesktopCanvasWallpaper(
    syncCanvas,
    preferences.background,
    preferences.backgroundBlur
  )
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false
  )
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-color-scheme: dark)")
    if (!query) return
    const changed = () => setSystemDark(query.matches)
    query.addEventListener("change", changed)
    return () => query.removeEventListener("change", changed)
  }, [])
  const [wallpaperStatus, setWallpaperStatus] = useState<
    "pending" | "injected" | "retrying"
  >("pending")
  const [effectStatus, setEffectStatus] = useState<{
    key: string
    status: "pending" | "applied" | "retrying"
  }>({ key: "", status: "pending" })
  // Canvas sliders can emit changes faster than WebView2 IPC completes.
  // Serialize updates and discard queued snapshots after a newer change.
  const appearanceSequence = useRef<Promise<void>>(Promise.resolve())
  const appearanceGeneration = useRef(0)

  // Apply the same Canvas and OS appearance to all acquired agent surfaces,
  // even when an agent tab is collapsed or not currently selected.
  const agentSurfaceKey = Array.from(
    new Set(
      (data?.surfaces ?? [])
        .filter(
          (surface) =>
            surface.owner === "managed_agent" && surface.state === "acquired"
        )
        .map((surface) => surface.surface_id)
    )
  )
    .sort()
    .join("|")
  const webviewEffect = resolveWebViewCanvasEffect(preferences, effectiveEffect)
  useManagedAgentSurfacePresentation({
    connected,
    surfaceIdsKey: agentSurfaceKey,
    theme: theme === "system" ? (systemDark ? "dark" : "light") : theme,
    canvas: syncCanvas,
    transparency: preferences.surfaceTransparency,
    effect: webviewEffect,
    animate: canvasEffectActive,
    wallpaper: canvasWallpaper,
    incarnation: `${targetId}/${data?.connection_generation}/${data?.run_id}`,
  })
  useEffect(() => {
    const generation = ++appearanceGeneration.current
    if (!connected || !primaryId) return
    const resolved =
      theme === "system" ? (systemDark ? "dark" : "light") : theme
    const timer = window.setTimeout(() => {
      appearanceSequence.current = appearanceSequence.current
        .catch(() => undefined)
        .then(async () => {
          for (let attempt = 0; attempt <= 12; attempt++) {
            if (generation !== appearanceGeneration.current) return
            try {
              await setDesktopSurfaceAppearance(
                primaryId,
                resolved,
                syncCanvas,
                preferences.surfaceTransparency
              )
              return
            } catch {
              if (attempt === 12) return
              await new Promise<void>((resolve) =>
                window.setTimeout(resolve, 1000)
              )
            }
          }
        })
    }, 100)
    return () => {
      appearanceGeneration.current++
      window.clearTimeout(timer)
    }
  }, [
    connected,
    primaryId,
    theme,
    systemDark,
    syncCanvas,
    preferences.surfaceTransparency,
    primaryRevealNonce,
    chatGPTStatus?.authenticated,
    chatGPTStatus?.desktop_profile_ready,
    data?.connection_generation,
    data?.run_id,
  ])
  const effectStatusKey = `${primaryId ?? ""}:${webviewEffect}:${canvasEffectActive}`
  const currentEffectStatus =
    effectStatus.key === effectStatusKey ? effectStatus.status : "pending"
  const effectGeneration = useRef(0)
  useEffect(() => {
    const generation = ++effectGeneration.current
    if (!connected || !primaryId) return
    let disposed = false
    // Serialize behind the Canvas on/off command. Never send effect scripts to
    // agent WebViews; the Rust host separately enforces primary-only access.
    appearanceSequence.current = appearanceSequence.current
      .catch(() => undefined)
      .then(async () => {
        for (let attempt = 0; attempt < 9; attempt++) {
          if (disposed || generation !== effectGeneration.current) return
          try {
            await setDesktopSurfaceCanvasEffect(
              primaryId,
              webviewEffect,
              canvasEffectActive
            )
            if (!disposed && generation === effectGeneration.current)
              setEffectStatus({ key: effectStatusKey, status: "applied" })
            return
          } catch {
            if (!disposed && generation === effectGeneration.current)
              setEffectStatus({ key: effectStatusKey, status: "retrying" })
            if (attempt === 8) return
            await new Promise<void>((resolve) =>
              window.setTimeout(resolve, 750)
            )
          }
        }
      })
    return () => {
      disposed = true
    }
  }, [
    connected,
    primaryId,
    webviewEffect,
    canvasEffectActive,
    effectStatusKey,
    data?.connection_generation,
    data?.run_id,
    primaryRevealNonce,
    chatGPTStatus?.authenticated,
  ])
  useEffect(() => {
    if (!connected || !primaryId || !canvasWallpaper || !syncCanvas) return
    let disposed = false
    // Schedule the status change outside the effect's synchronous setup; the
    // generation guard prevents it from clobbering a newer native transfer.
    queueMicrotask(() => {
      if (!disposed) setWallpaperStatus("pending")
    })
    let lastApplied = ""
    let imageSent = false

    const sync = () => {
      const element = Array.from(
        document.querySelectorAll<HTMLElement>("[data-native-surface]")
      ).find((node) => node.dataset.nativeSurface === primaryId)
      if (!element) return
      const bounds = element.getBoundingClientRect()
      if (bounds.width < 1 || bounds.height < 1) return
      const offsetX = Math.round((canvasWallpaper.left - bounds.left) * 10) / 10
      const offsetY = Math.round((canvasWallpaper.top - bounds.top) * 10) / 10
      const marker = `${offsetX}:${offsetY}:${canvasWallpaper.width}:${canvasWallpaper.height}`
      if (lastApplied === marker) return
      lastApplied = marker

      // Wallpaper IPC is queued behind appearance updates, including the
      // initial prefers-color-scheme emulation and native transparency.
      appearanceSequence.current = appearanceSequence.current
        .catch(() => undefined)
        .then(async () => {
          if (disposed) return
          try {
            await setDesktopSurfaceCanvasWallpaper(
              primaryId,
              imageSent ? "" : canvasWallpaper.image,
              canvasWallpaper.width,
              canvasWallpaper.height,
              offsetX,
              offsetY
            )
            imageSent = true
            setWallpaperStatus("injected")
          } catch {
            if (!disposed) {
              lastApplied = ""
              imageSent = false
              setWallpaperStatus("retrying")
            }
          }
        })
    }

    sync()
    const interval = window.setInterval(sync, 450)
    window.addEventListener("scroll", sync, true)
    window.addEventListener("resize", sync)
    return () => {
      disposed = true
      window.clearInterval(interval)
      window.removeEventListener("scroll", sync, true)
      window.removeEventListener("resize", sync)
    }
  }, [
    connected,
    primaryId,
    canvasWallpaper,
    syncCanvas,
    data?.connection_generation,
    primaryRevealNonce,
  ])

  return {
    preferences,
    syncCanvas,
    canvasWallpaper,
    wallpaperStatus,
    webviewEffect,
    canvasEffectActive,
    currentEffectStatus,
  }
}
