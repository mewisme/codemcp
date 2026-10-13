import { describe, expect, it, vi } from "vitest"

import bootstrap from "../../src-tauri/src/native/canvas_appearance.js?raw"

type PrimaryWindow = {
  __codemcpCanvas?: (canvas: boolean, transparency: number) => boolean
  __codemcpCanvasSheet?: { cssText: string }
  __codemcpCanvasEffect?: (effect: string, animate: boolean) => boolean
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
  const effect = (name: string, animate = true) =>
    pageWindow.__codemcpCanvasEffect?.(name, animate)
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
  return { pageDocument, refresh, apply, effect, wallpaper }
}

describe("native primary WebView Canvas injection", () => {
  it("applies an allowlisted companion effect, restores it, and clears it with Canvas", () => {
    const { pageDocument, apply, effect, refresh } = primaryDocument()
    expect(effect("grid", true)).toBe(false)
    expect(apply(true, 40)).toBe(true)
    expect(effect("eval(alert(1))", true)).toBe(false)
    expect(effect("grid", true)).toBe(true)
    let css =
      pageDocument.getElementById("codemcp-canvas-effect")?.textContent ?? ""
    expect(css).toContain('main[class*="MainContentSurface-"]::after')
    expect(css).toContain("codemcp-webview-grid")
    expect(css).toContain("pointer-events:none")
    expect(effect("clouds", false)).toBe(true)
    css =
      pageDocument.getElementById("codemcp-canvas-effect")?.textContent ?? ""
    expect(css).toContain("codemcp-webview-clouds")
    expect(css).toContain("animation:none!important")
    pageDocument.getElementById("codemcp-canvas-effect")?.remove()
    refresh()
    expect(
      pageDocument.getElementById("codemcp-canvas-effect")?.textContent
    ).toContain("codemcp-webview-clouds")
    expect(apply(false, 40)).toBe(true)
    expect(pageDocument.getElementById("codemcp-canvas-effect")).toBeNull()
    expect(effect("grid", true)).toBe(false)
    refresh()
    expect(pageDocument.getElementById("codemcp-canvas-effect")).toBeNull()
  })

  it("uses constructed effect stylesheets when ChatGPT forbids inline CSS", () => {
    const { pageDocument, apply, effect } = primaryDocument(
      "https://chatgpt.com",
      true
    )
    expect(apply(true, 55)).toBe(true)
    expect(effect("vhs", true)).toBe(true)
    expect(pageDocument.adoptedStyleSheets).toHaveLength(2)
    expect(pageDocument.getElementById("codemcp-canvas-effect")).toBeNull()
    expect(
      (pageDocument.adoptedStyleSheets[1] as unknown as MockConstructedSheet)
        .cssText
    ).toContain("codemcp-webview-vhs")
    expect(effect("none", false)).toBe(true)
    expect(pageDocument.adoptedStyleSheets).toHaveLength(1)
    expect(apply(false, 55)).toBe(true)
    expect(pageDocument.adoptedStyleSheets).toHaveLength(0)
  })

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
      const { pageDocument, apply, wallpaper } = primaryDocument()
      expect(apply(true, 60)).toBe(true)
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

  it("does not restore a wallpaper when Canvas is disabled during image decode", async () => {
    const create = Object.getOwnPropertyDescriptor(URL, "createObjectURL")
    const revoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
    const revokeObjectUrl = vi.fn()
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:https://chatgpt.com/pending-wallpaper"),
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrl,
    })
    let resolveDecode: (() => void) | undefined
    class ImageWithPendingDecode {
      src = ""
      decode() {
        return new Promise<void>((resolve) => {
          resolveDecode = resolve
        })
      }
    }
    vi.stubGlobal("Image", ImageWithPendingDecode)
    try {
      const { pageDocument, apply, wallpaper } = primaryDocument()
      expect(apply(true, 60)).toBe(true)
      const pending = wallpaper("data:image/webp;base64,AAAA", 1920, 1080, 0, 0)
      expect(resolveDecode).toBeDefined()
      expect(apply(false, 60)).toBe(true)
      resolveDecode?.()
      expect(await pending).toBe(false)
      expect(pageDocument.getElementById("codemcp-wallpaper")).toBeNull()
      expect(revokeObjectUrl).toHaveBeenCalledWith(
        "blob:https://chatgpt.com/pending-wallpaper"
      )
    } finally {
      vi.unstubAllGlobals()
      if (create) Object.defineProperty(URL, "createObjectURL", create)
      else Reflect.deleteProperty(URL, "createObjectURL")
      if (revoke) Object.defineProperty(URL, "revokeObjectURL", revoke)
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
      expect(css).toContain('html,[class*="FullHeightPageSurfaceLayout-"]')
      expect(css).toContain('main[class*="MainContentSurface-"]')
      expect(css).toContain("--codemcp-canvas-main-tint")
      expect(css).toContain("--codemcp-canvas-sidebar-tint")
      expect(css).toContain("background-size:100% 100%,1920px 1080px")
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
    expect(css).toContain('[class*="FullHeightPageSurfaceLayout-"]')
    expect(css).toContain('main[class*="MainContentSurface-"]')
    expect(css).toContain(
      'div.sidebar-navigation:not([class*="ConversationSidebar-"])'
    )
    expect(css).toContain(
      '[class*="ComposerLayoutRoot-"],[class~="bg-surface"],[class~="browser:bg-surface"]{background-color:var(--codemcp-canvas-raised-tint)!important}'
    )
    expect(css).toContain(
      '[class~="group/thread-scroll-layout"] [class~="pointer-events-none"][class~="absolute"][class~="inset-x-0"][class~="-top-8"]{background-color:transparent!important;background-image:none!important}'
    )
    expect(css).toContain("--codemcp-canvas-raised-tint:rgba(37,37,40,0.89)")
    expect(css).toContain("--codemcp-canvas-raised-tint:rgba(245,245,247,0.89)")
    expect(css).not.toContain('[class~="bg-composer-primary"]')
    expect(css).not.toContain("button{background")
    expect(css).toContain("@media(prefers-color-scheme:dark)")
    expect(pageDocument.documentElement.classList.contains("dark")).toBe(true)
    expect(pageDocument.documentElement.getAttribute("data-theme")).toBeNull()

    expect(apply(true, 80)).toBe(true)
    expect(
      pageDocument.getElementById("codemcp-appearance")?.textContent
    ).toContain("--main-surface-primary:rgba(18,18,20,0.22)")
    expect(
      pageDocument.getElementById("codemcp-appearance")?.textContent
    ).toContain("--codemcp-canvas-raised-tint:rgba(37,37,40,0.35)")
    expect(apply(false, 80)).toBe(true)
    expect(pageDocument.getElementById("codemcp-appearance")).toBeNull()
  })

  it("clears only the full-width composer scrim and its gradient behind the input", () => {
    const { pageDocument, apply } = primaryDocument()
    pageDocument.body.innerHTML = `
      <main class="MainContentSurface-example">
        <div class="group/thread-scroll-layout">
          <div class="pointer-events-none absolute inset-x-0 -top-8 bg-gradient-to-t"></div>
          <div class="pointer-events-none absolute inset-x-0 -top-8 bottom-0 mt-8 bg-surface"></div>
          <div class="ComposerLayoutRoot-example"></div>
          <button class="bg-composer-primary"></button>
        </div>
        <div class="pointer-events-none absolute inset-x-0 -top-8 bg-surface"></div>
      </main>
    `
    expect(apply(true, 47)).toBe(true)
    const scrimSelector =
      '[class~="group/thread-scroll-layout"] [class~="pointer-events-none"][class~="absolute"][class~="inset-x-0"][class~="-top-8"]'
    expect(pageDocument.querySelectorAll(scrimSelector)).toHaveLength(2)
    expect(
      pageDocument
        .querySelector(".ComposerLayoutRoot-example")
        ?.matches(scrimSelector)
    ).toBe(false)
    expect(
      pageDocument.querySelector(".bg-composer-primary")?.matches(scrimSelector)
    ).toBe(false)
    const css =
      pageDocument.getElementById("codemcp-appearance")?.textContent ?? ""
    expect(css).toContain(
      `${scrimSelector}{background-color:transparent!important;background-image:none!important}`
    )
    expect(apply(false, 47)).toBe(true)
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
