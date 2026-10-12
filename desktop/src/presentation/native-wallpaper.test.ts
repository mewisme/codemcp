import { afterEach, describe, expect, it, vi } from "vitest"

import { captureDesktopCanvasWallpaper } from "./native-wallpaper"

afterEach(() => vi.restoreAllMocks())

describe("Desktop Canvas wallpaper capture", () => {
  it("captures the visible wallpaper with object-cover and blur in bounded WebP", () => {
    const viewport = document.createElement("div")
    const image = document.createElement("img")
    viewport.append(image)
    document.body.append(viewport)
    Object.defineProperties(image, {
      complete: { configurable: true, value: true },
      naturalWidth: { configurable: true, value: 640 },
      naturalHeight: { configurable: true, value: 360 },
    })
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      left: 32,
      top: 12,
      width: 1920,
      height: 1080,
      x: 32,
      y: 12,
      right: 1952,
      bottom: 1092,
      toJSON: () => ({}),
    })
    const context = {
      fillStyle: "",
      filter: "",
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as GPUCanvasContext
    )
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/webp;base64,AAAA"
    )
    const wallpaper = captureDesktopCanvasWallpaper(image, 40)
    expect(wallpaper).toEqual({
      image: "data:image/webp;base64,AAAA",
      left: 32,
      top: 12,
      width: 1920,
      height: 1080,
    })
    expect(context.drawImage).toHaveBeenCalledOnce()
    expect(context.filter).toContain("blur(7.2px)")
    viewport.remove()
  })

  it("does not transmit an unloaded wallpaper", () => {
    const parent = document.createElement("div")
    const image = document.createElement("img")
    parent.append(image)
    document.body.append(parent)
    expect(captureDesktopCanvasWallpaper(image, 0)).toBeNull()
    parent.remove()
  })

  it("can capture a detached local wallpaper using the Canvas shell bounds", () => {
    const image = document.createElement("img")
    Object.defineProperties(image, {
      complete: { configurable: true, value: true },
      naturalWidth: { configurable: true, value: 800 },
      naturalHeight: { configurable: true, value: 600 },
    })
    const context = {
      fillStyle: "",
      filter: "",
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as GPUCanvasContext
    )
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/webp;base64,AAAA"
    )
    expect(
      captureDesktopCanvasWallpaper(image, 0, new DOMRect(10, 20, 600, 400))
    ).toEqual({
      image: "data:image/webp;base64,AAAA",
      left: 10,
      top: 20,
      width: 600,
      height: 400,
    })
  })
})
