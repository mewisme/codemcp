import { useEffect, useState } from "react"

import { useCanvasBackgroundUrl } from "./background-storage"

const MAX_IMAGE_BYTES = 1_150_000
const MAX_RENDER_WIDTH = 1440

export type DesktopCanvasWallpaper = {
  image: string
  left: number
  top: number
  width: number
  height: number
}

/**
 * Rasterize the same Canvas wallpaper the Desktop shell is displaying.
 * WebView2 child windows cannot reliably composite the parent's WebView
 * backing store on Windows. Only a compressed snapshot crosses native IPC.
 *
 * This also supports locally uploaded wallpapers: their object URLs live in
 * the Desktop origin and cannot be loaded directly by chatgpt.com.
 */
export function captureDesktopCanvasWallpaper(
  element: HTMLImageElement,
  backgroundBlur: number,
  viewportRect?: DOMRect
): DesktopCanvasWallpaper | null {
  const viewport = element.parentElement
  if (
    (!viewport && !viewportRect) ||
    !element.complete ||
    !element.naturalWidth ||
    !element.naturalHeight
  )
    return null

  const rect = viewportRect ?? viewport!.getBoundingClientRect()
  if (
    rect.width < 1 ||
    rect.height < 1 ||
    !Number.isFinite(rect.width + rect.height)
  )
    return null

  try {
    const canvas = document.createElement("canvas")
    let scale = Math.min(1, MAX_RENDER_WIDTH / rect.width)
    for (let attempt = 0; attempt < 3; attempt++) {
      canvas.width = Math.max(1, Math.round(rect.width * scale))
      canvas.height = Math.max(1, Math.round(rect.height * scale))
      const context = canvas.getContext("2d", { alpha: false })
      if (!context) return null

      const factor =
        Math.max(
          canvas.width / element.naturalWidth,
          canvas.height / element.naturalHeight
        ) * (backgroundBlur > 0 ? 1.04 : 1)
      const width = element.naturalWidth * factor
      const height = element.naturalHeight * factor
      context.fillStyle = "#222"
      context.fillRect(0, 0, canvas.width, canvas.height)
      const blurPixels =
        Math.round((Math.max(0, backgroundBlur) / 100) * 24 * scale * 100) / 100
      context.filter = `blur(${blurPixels}px)`
      context.drawImage(
        element,
        (canvas.width - width) / 2,
        (canvas.height - height) / 2,
        width,
        height
      )

      const image = canvas.toDataURL("image/webp", attempt === 0 ? 0.65 : 0.5)
      if (
        image.startsWith("data:image/webp;base64,") &&
        image.length <= MAX_IMAGE_BYTES
      )
        return {
          image,
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        }

      scale *= 0.7
    }
  } catch {
    // The image may be tainted by a cross-origin source; leave the normal
    // transparent backing in place rather than issuing an invalid native IPC.
  }
  return null
}

/** Observe the Canvas background that the shell actually rendered. */
export function useDesktopCanvasWallpaper(
  canvasEnabled: boolean,
  background: string,
  backgroundBlur: number
): DesktopCanvasWallpaper | null {
  const [wallpaper, setWallpaper] = useState<DesktopCanvasWallpaper | null>(
    null
  )
  const backgroundSource = useCanvasBackgroundUrl(
    canvasEnabled ? background : ""
  )

  useEffect(() => {
    if (!canvasEnabled) {
      // The public hook return value is already gated below. Clear the
      // cached capture asynchronously to avoid a cascading effect render.
      let active = true
      queueMicrotask(() => {
        if (active) setWallpaper(null)
      })
      return () => {
        active = false
      }
    }

    let previousImage: HTMLImageElement | null = null
    let previousKey = ""
    let watcher: ResizeObserver | undefined
    let disposed = false
    const fallbackImage = new Image()

    const refresh = () => {
      if (disposed) return
      const desktopImage = document.querySelector<HTMLImageElement>(
        "img[data-desktop-canvas-background]"
      )
      const image =
        desktopImage?.complete && desktopImage.naturalWidth > 0
          ? desktopImage
          : fallbackImage
      const viewport =
        desktopImage?.parentElement ??
        document.querySelector<HTMLElement>("[data-desktop-canvas-shell]")
      if (!viewport) return
      if (image !== previousImage) {
        if (previousImage) previousImage.removeEventListener("load", refresh)
        watcher?.disconnect()
        watcher = undefined
        previousImage = image
        previousKey = ""
        image?.addEventListener("load", refresh)
        if (typeof ResizeObserver !== "undefined") {
          watcher = new ResizeObserver(refresh)
          watcher.observe(viewport)
        }
      }

      const rect = viewport.getBoundingClientRect()
      const key = [
        image.currentSrc || image.src,
        image.naturalWidth,
        image.naturalHeight,
        Math.round(rect.width),
        Math.round(rect.height),
        backgroundBlur,
      ].join("|")
      if (key === previousKey) return
      const captured = captureDesktopCanvasWallpaper(
        image,
        backgroundBlur,
        rect
      )
      if (!captured) return
      previousKey = key
      setWallpaper(captured)
    }

    fallbackImage.addEventListener("load", refresh)
    if (backgroundSource) fallbackImage.src = backgroundSource
    refresh()
    const interval = window.setInterval(refresh, 800)
    window.addEventListener("resize", refresh)
    return () => {
      disposed = true
      window.clearInterval(interval)
      window.removeEventListener("resize", refresh)
      previousImage?.removeEventListener("load", refresh)
      fallbackImage.removeEventListener("load", refresh)
      fallbackImage.src = ""
      watcher?.disconnect()
    }
  }, [canvasEnabled, background, backgroundBlur, backgroundSource])

  return canvasEnabled ? wallpaper : null
}
