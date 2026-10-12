import { useEffect, useRef } from "react"

import {
  setDesktopSurfaceAppearance,
  setDesktopSurfaceCanvasEffect,
  setDesktopSurfaceCanvasWallpaper,
} from "@/native"
import type { DesktopCanvasWallpaper } from "@/presentation/native-wallpaper"
import type { WebViewCanvasEffect } from "@/presentation/webview-effect-sync"

type ManagedSurfacePresentation = {
  connected: boolean
  surfaceIdsKey: string
  theme: "light" | "dark"
  canvas: boolean
  transparency: number
  effect: WebViewCanvasEffect
  animate: boolean
  wallpaper: DesktopCanvasWallpaper | null
  incarnation: string
}

/**
 * Mirror the primary WebView's appearance contract to every acquired agent.
 * Native surfaces retain independent ownership, visibility, and navigation.
 * Commands are serialized per surface, so a late navigation or theme update
 * cannot overtake its replacement or its effect/wallpaper update.
 */
export function useManagedAgentSurfacePresentation({
  connected,
  surfaceIdsKey,
  theme,
  canvas,
  transparency,
  effect,
  animate,
  wallpaper,
  incarnation,
}: ManagedSurfacePresentation) {
  const sequences = useRef(new Map<string, Promise<void>>())

  useEffect(() => {
    if (!connected || !surfaceIdsKey) return
    let disposed = false
    const surfaceIds = surfaceIdsKey.split("|")

    for (const surfaceId of surfaceIds) {
      const previous = sequences.current.get(surfaceId) ?? Promise.resolve()
      const job = previous
        .catch(() => undefined)
        .then(async () => {
          const retry = async (
            apply: () => Promise<void>,
            attempts: number,
            interval: number
          ) => {
            for (let attempt = 0; attempt < attempts; attempt++) {
              if (disposed) return false
              try {
                await apply()
                return true
              } catch {
                if (attempt === attempts - 1) return false
                await new Promise<void>((resolve) =>
                  window.setTimeout(resolve, interval)
                )
              }
            }
            return false
          }
          // The same appearance call used by primary sets the OS color scheme,
          // transparent native backing and ChatGPT's Canvas materials.
          const ready = await retry(
            () =>
              setDesktopSurfaceAppearance(
                surfaceId,
                theme,
                canvas,
                transparency
              ),
            13,
            1000
          )
          if (!ready || disposed) return
          await retry(
            () => setDesktopSurfaceCanvasEffect(surfaceId, effect, animate),
            9,
            750
          )
        })
      sequences.current.set(surfaceId, job)
      void job.finally(() => {
        if (sequences.current.get(surfaceId) === job) {
          sequences.current.delete(surfaceId)
        }
      })
    }
    return () => {
      disposed = true
    }
  }, [
    connected,
    surfaceIdsKey,
    theme,
    canvas,
    transparency,
    effect,
    animate,
    incarnation,
  ])

  useEffect(() => {
    if (!connected || !surfaceIdsKey || !canvas || !wallpaper) return
    let disposed = false
    const sent = new Map<string, { marker: string; imageSent: boolean }>()
    const surfaceIds = new Set(surfaceIdsKey.split("|"))

    const sync = () => {
      // Only visible agent surfaces have DOM bounds. Hidden agents still
      // receive appearance and effects, then get wallpaper when revealed.
      for (const element of document.querySelectorAll<HTMLElement>(
        "[data-native-surface]"
      )) {
        const surfaceId = element.dataset.nativeSurface
        if (!surfaceId || !surfaceIds.has(surfaceId)) continue
        const bounds = element.getBoundingClientRect()
        if (bounds.width < 1 || bounds.height < 1) continue
        const offsetX = Math.round((wallpaper.left - bounds.left) * 10) / 10
        const offsetY = Math.round((wallpaper.top - bounds.top) * 10) / 10
        const marker = `${offsetX}:${offsetY}:${wallpaper.width}:${wallpaper.height}`
        const item = sent.get(surfaceId) ?? { marker: "", imageSent: false }
        if (item.marker === marker) continue
        item.marker = marker
        sent.set(surfaceId, item)
        const previous = sequences.current.get(surfaceId) ?? Promise.resolve()
        const job = previous
          .catch(() => undefined)
          .then(async () => {
            if (disposed) return
            try {
              await setDesktopSurfaceCanvasWallpaper(
                surfaceId,
                item.imageSent ? "" : wallpaper.image,
                wallpaper.width,
                wallpaper.height,
                offsetX,
                offsetY
              )
              item.imageSent = true
            } catch {
              if (!disposed) {
                item.marker = ""
                item.imageSent = false
              }
            }
          })
        sequences.current.set(surfaceId, job)
        void job.finally(() => {
          if (sequences.current.get(surfaceId) === job) {
            sequences.current.delete(surfaceId)
          }
        })
      }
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
  }, [connected, surfaceIdsKey, canvas, wallpaper, incarnation])
}
