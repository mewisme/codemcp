import { describe, expect, it, vi } from "vitest"
import bootstrap from "../../src-tauri/src/native/canvas_appearance.js?raw"

type PrimaryWindow = {
  __codemcpCanvas?: (canvas: boolean, transparency: number) => boolean
  __codemcpCanvasSheet?: { cssText: string }
  __codemcpCanvasWallpaper?: (
    image: string,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number
  ) => Promise<boolean>
}

const executeBootstrap = new Function(
  "window",
  "document",
  "location",
  "sessionStorage",
  "CSSStyleSheet",
  bootstrap
) as (
  pageWindow: PrimaryWindow,
  pageDocument: Document,
  location: { origin: string },
  storage: {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
  },
  sheetConstructor?: new () => { replaceSync(css: string): void }
) => void

class MockConstructedSheet {
  cssText = ""
  replaceSync(css: string) {
    this.cssText = css
  }
}

function primaryDocument(
  origin = "https://chatgpt.com",
  constructable = false
) {
  const pageDocument = document.implementation.createHTMLDocument("ChatGPT")
  pageDocument.body.innerHTML = '<div id="__next"></div>'
  if (constructable) {
    Object.defineProperty(pageDocument, "adoptedStyleSheets", {
      value: [],
      writable: true,
      configurable: true,
    })
  }
  const pageWindow: PrimaryWindow = {}
  const entries = new Map<string, string>()
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value)
    },
    removeItem: (key: string) => entries.delete(key),
  }
  const refresh = () =>
    executeBootstrap(
      pageWindow,
      pageDocument,
      { origin },
      storage,
      constructable ? MockConstructedSheet : undefined
    )
  refresh()
  const apply = (canvas: boolean, transparency: number) =>
    pageWindow.__codemcpCanvas?.(canvas, transparency)
  const wallpaper = (
    image: string,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number
  ) =>
    pageWindow.__codemcpCanvasWallpaper?.(
      image,
      width,
      height,
      offsetX,
      offsetY
    )
  return { pageDocument, refresh, apply, wallpaper }
}

describe("native primary WebView Canvas injection", () => {
  it("falls back to data URL when the page's CSP rejects blob images", async () => {
    const oldCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL")
    const oldRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:https://chatgpt.com/wallpaper"),
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    })
    class ImageWithRestrictedBlob {
      src = ""
      decode() {
        return this.src.startsWith("blob:")
          ? Promise.reject(new Error("CSP blocked blob image"))
          : Promise.resolve()
      }
    }
    vi.stubGlobal("Image", ImageWithRestrictedBlob)
    try {
      const { pageDocument, wallpaper } = primaryDocument()
      expect(
        await wallpaper("data:image/webp;base64,AAAA", 1024, 720, -120, -60)
      ).toBe(true)
      expect(
        pageDocument.getElementById("codemcp-wallpaper")?.textContent
      ).toContain('background-image:url("data:image/webp;base64,AAAA")')
    } finally {
      vi.unstubAllGlobals()
      if (oldCreate) Object.defineProperty(URL, "createObjectURL", oldCreate)
      else Reflect.deleteProperty(URL, "createObjectURL")
      if (oldRevoke) Object.defineProperty(URL, "revokeObjectURL", oldRevoke)
      else Reflect.deleteProperty(URL, "revokeObjectURL")
    }
  })

  it("mirrors the wallpaper at Desktop coordinates and clears it in Standard mode", async () => {
    const objectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL")
    const revokeUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:https://chatgpt.com/canvas-wallpaper"),
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    })
    try {
      const { pageDocument, apply, wallpaper, refresh } = primaryDocument()
      expect(apply(true, 60)).toBe(true)
      expect(
        await wallpaper("data:image/webp;base64,AAAA", 1920, 1080, -240, -120)
      ).toBe(true)
      const css =
        pageDocument.getElementById("codemcp-wallpaper")?.textContent ?? ""
      expect(css).toContain(
        'background-image:url("blob:https://chatgpt.com/canvas-wallpaper")'
      )
      expect(css).toContain("background-size:1920px 1080px")
      expect(css).toContain("background-position:-240px -120px")
      expect(await wallpaper("", 1920, 1080, -160, -80)).toBe(true)
      expect(
        pageDocument.getElementById("codemcp-wallpaper")?.textContent
      ).toContain("background-position:-160px -80px")
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
      pageDocument.getElementById("codemcp-wallpaper")?.remove()
      refresh()
      expect(pageDocument.getElementById("codemcp-wallpaper")).not.toBeNull()
      expect(apply(false, 60)).toBe(true)
      expect(pageDocument.getElementById("codemcp-wallpaper")).toBeNull()
    } finally {
      if (objectUrl) Object.defineProperty(URL, "createObjectURL", objectUrl)
      else Reflect.deleteProperty(URL, "createObjectURL")
      if (revokeUrl) Object.defineProperty(URL, "revokeObjectURL", revokeUrl)
      else Reflect.deleteProperty(URL, "revokeObjectURL")
    }
  })

  it("uses a constructed stylesheet when inline styles are restricted", () => {
    const { pageDocument, apply } = primaryDocument("https://chatgpt.com", true)
    expect(apply(true, 60)).toBe(true)
    expect(pageDocument.getElementById("codemcp-appearance")).toBeNull()
    expect(pageDocument.adoptedStyleSheets).toHaveLength(1)
    const sheet = pageDocument
      .adoptedStyleSheets[0] as unknown as MockConstructedSheet
    expect(sheet.cssText).toContain("--main-surface-primary:rgba(18,18,20,0.4)")
    expect(apply(false, 60)).toBe(true)
    expect(pageDocument.adoptedStyleSheets).toHaveLength(0)
  })

  it("uses translucent ChatGPT surface tokens without overriding light/dark", () => {
    const { pageDocument, apply } = primaryDocument()
    pageDocument.documentElement.classList.add("dark")
    expect(apply(true, 24)).toBe(true)
    const css =
      pageDocument.getElementById("codemcp-appearance")?.textContent ?? ""
    expect(css).toContain("--main-surface-primary:rgba(18,18,20,0.76)")
    expect(css).toContain("--sidebar-surface-primary:rgba(250,250,251,0.76)")
    expect(css).toContain("background-color:transparent!important")
    expect(css).toContain("@media(prefers-color-scheme:dark)")
    expect(pageDocument.documentElement.classList.contains("dark")).toBe(true)
    expect(pageDocument.documentElement.getAttribute("data-theme")).toBeNull()

    expect(apply(true, 80)).toBe(true)
    expect(
      pageDocument.getElementById("codemcp-appearance")?.textContent
    ).toContain("--main-surface-primary:rgba(18,18,20,0.22)")
    expect(apply(false, 80)).toBe(true)
    expect(pageDocument.getElementById("codemcp-appearance")).toBeNull()
  })

  it("restores Canvas CSS on navigation but rejects other origins", () => {
    const { pageDocument, apply, refresh } = primaryDocument()
    expect(apply(true, 40)).toBe(true)
    pageDocument.getElementById("codemcp-appearance")?.remove()
    refresh()
    expect(
      pageDocument.getElementById("codemcp-appearance")?.textContent
    ).toContain("--main-surface-primary:rgba(18,18,20,0.6)")

    const other = primaryDocument("https://example.com")
    expect(other.apply(true, 40)).toBe(false)
    expect(other.pageDocument.getElementById("codemcp-appearance")).toBeNull()
  })
})
