// Runs at document start in the primary WebView only. The Desktop shell
// controls the theme using WebView2 media emulation; this script never changes
// ChatGPT's theme, DOM classes, or account preferences.
;(() => {
  window.__codemcpCanvas = (canvas, transparency) => {
    if (location.origin !== "https://chatgpt.com") return false

    const apply = () => {
      let style = document.getElementById("codemcp-appearance")
      if (!canvas) {
        style?.remove()
        if (window.__codemcpCanvasSheet && "adoptedStyleSheets" in document) {
          document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
            (sheet) => sheet !== window.__codemcpCanvasSheet
          )
        }
        window.__codemcpCanvasSheet = undefined
        window.__codemcpCanvasWallpaperClear?.()
        return
      }
      if (!document.documentElement) return

      // Native WebView2 backgrounds can only be fully opaque/transparent.
      // The alpha of ChatGPT's native surface tokens supplies the intermediate
      // glass opacity, while preserving readable elevated surfaces.
      const alpha = Math.max(
        0.22,
        1 - Math.max(0, Math.min(100, transparency)) / 100
      )
      const raised = Math.min(1, alpha + 0.13)
      const layer = (base, elevated, sidebar, secondary) =>
        `html,body,body>div#__next,body>div#root{background-color:transparent!important}` +
        `:root{--main-surface-primary:rgba(${base},${alpha})!important;` +
        `--main-surface-secondary:rgba(${elevated},${raised})!important;` +
        `--main-surface-tertiary:rgba(${elevated},${raised})!important;` +
        `--sidebar-surface-primary:rgba(${sidebar},${alpha})!important;` +
        `--sidebar-surface-secondary:rgba(${secondary},${raised})!important;` +
        `--sidebar-surface-tertiary:rgba(${secondary},${raised})!important}` +
        // ChatGPT's utility classes sometimes use direct background values
        // rather than inherited theme tokens. Cover its known surface classes
        // without affecting individual message bubbles or arbitrary content.
        `[class~="bg-token-main-surface-primary"]{background-color:rgba(${base},${alpha})!important}` +
        `[class~="bg-token-sidebar-surface-primary"]{background-color:rgba(${sidebar},${alpha})!important}` +
        `[class~="bg-token-main-surface-secondary"]{background-color:rgba(${elevated},${raised})!important}` +
        `[class~="bg-token-sidebar-surface-secondary"]{background-color:rgba(${secondary},${raised})!important}`
      const css =
        `@media(prefers-color-scheme:light){${layer("255,255,255", "245,245,247", "250,250,251", "241,241,244")}}` +
        `@media(prefers-color-scheme:dark){${layer("18,18,20", "37,37,40", "23,23,25", "38,38,42")}}`

      // Constructable stylesheets are not inline <style> elements, so this
      // works with sites that restrict inline styles in their CSP.
      if (
        "adoptedStyleSheets" in document &&
        typeof CSSStyleSheet !== "undefined" &&
        typeof CSSStyleSheet.prototype.replaceSync === "function"
      ) {
        try {
          const sheet = window.__codemcpCanvasSheet ?? new CSSStyleSheet()
          sheet.replaceSync(css)
          if (!document.adoptedStyleSheets.includes(sheet)) {
            document.adoptedStyleSheets = [
              ...document.adoptedStyleSheets,
              sheet,
            ]
          }
          window.__codemcpCanvasSheet = sheet
          style?.remove()
          return
        } catch {
          // Fall back to a normal style element if CSSOM is unavailable.
        }
      }

      if (!style) {
        style = document.createElement("style")
        style.id = "codemcp-appearance"
        ;(document.head ?? document.documentElement).appendChild(style)
      }
      style.textContent = css
    }

    if (document.documentElement) apply()
    else document.addEventListener("DOMContentLoaded", apply, { once: true })
    try {
      sessionStorage.setItem(
        "codemcp-canvas",
        JSON.stringify([canvas, transparency])
      )
    } catch {
      // Session storage can be disabled without breaking live appearance.
    }
    return true
  }

  window.__codemcpCanvasWallpaperClear = () => {
    if (
      window.__codemcpCanvasWallpaperSheet &&
      "adoptedStyleSheets" in document
    ) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (sheet) => sheet !== window.__codemcpCanvasWallpaperSheet
      )
    }
    document.getElementById("codemcp-wallpaper")?.remove()
    window.__codemcpCanvasWallpaperSheet = undefined
    if (window.__codemcpCanvasWallpaperObjectUrl) {
      URL.revokeObjectURL(window.__codemcpCanvasWallpaperObjectUrl)
      window.__codemcpCanvasWallpaperObjectUrl = undefined
    }
    window.__codemcpCanvasWallpaperImage = undefined
    try {
      sessionStorage.removeItem("codemcp-wallpaper-image")
      sessionStorage.removeItem("codemcp-wallpaper-geometry")
    } catch {
      // Storage is not required for live updates.
    }
  }

  // Mirror the Desktop wallpaper inside this native WebView. On Windows an
  // alpha-0 WebView2 child HWND can still obscure another WebView's pixels,
  // so drawing a matching backdrop in the child itself is more reliable.
  window.__codemcpCanvasWallpaper = async (
    image,
    width,
    height,
    offsetX,
    offsetY
  ) => {
    if (location.origin !== "https://chatgpt.com") return false
    // An empty image updates only the geometry of a previously transferred
    // wallpaper. This keeps resize IPC cheap even with a high-resolution image.
    const sourceImage = image || window.__codemcpCanvasWallpaperImage
    if (
      typeof sourceImage !== "string" ||
      !sourceImage.startsWith("data:image/webp;base64,") ||
      ![width, height, offsetX, offsetY].every(Number.isFinite)
    )
      return false

    // initialization_script executes at document start, before <html> and
    // <head> necessarily exist. Reapply the session snapshot once they do.
    if (!document.documentElement) {
      document.addEventListener(
        "DOMContentLoaded",
        () =>
          window.__codemcpCanvasWallpaper(
            sourceImage,
            width,
            height,
            offsetX,
            offsetY
          ),
        { once: true }
      )
      return true
    }

    try {
      const changed = window.__codemcpCanvasWallpaperImage !== sourceImage
      if (window.__codemcpCanvasWallpaperImage !== sourceImage) {
        const encoded = sourceImage.slice("data:image/webp;base64,".length)
        const decoded = atob(encoded)
        const bytes = new Uint8Array(decoded.length)
        for (let i = 0; i < decoded.length; i++)
          bytes[i] = decoded.charCodeAt(i)
        let newUrl = URL.createObjectURL(
          new Blob([bytes], { type: "image/webp" })
        )
        // A CSS rule can be accepted while its image is blocked by the site's
        // image CSP. Acknowledge only when an image source actually decodes.
        if (typeof Image === "function" && "decode" in Image.prototype) {
          const preview = new Image()
          preview.src = newUrl
          try {
            await preview.decode()
          } catch {
            preview.src = sourceImage
            try {
              await preview.decode()
              URL.revokeObjectURL(newUrl)
              newUrl = sourceImage
            } catch {
              URL.revokeObjectURL(newUrl)
              return false
            }
          }
        }
        if (window.__codemcpCanvasWallpaperObjectUrl?.startsWith("blob:"))
          URL.revokeObjectURL(window.__codemcpCanvasWallpaperObjectUrl)
        window.__codemcpCanvasWallpaperObjectUrl = newUrl
        window.__codemcpCanvasWallpaperImage = sourceImage
      }
      const source = window.__codemcpCanvasWallpaperObjectUrl
      // Both offsets are relative to the Desktop Canvas background, not the
      // native child's own viewport. This avoids restarting the wallpaper at
      // the WebView's top-left when the user resizes or moves the panels.
      const css =
        `html{background-image:url("${source}")!important;` +
        `background-size:${width}px ${height}px!important;` +
        `background-position:${offsetX}px ${offsetY}px!important;` +
        `background-attachment:fixed!important;` +
        `background-repeat:no-repeat!important}`
      let style = document.getElementById("codemcp-wallpaper")
      if (
        "adoptedStyleSheets" in document &&
        typeof CSSStyleSheet !== "undefined" &&
        typeof CSSStyleSheet.prototype.replaceSync === "function"
      ) {
        try {
          const sheet =
            window.__codemcpCanvasWallpaperSheet ?? new CSSStyleSheet()
          sheet.replaceSync(css)
          if (!document.adoptedStyleSheets.includes(sheet))
            document.adoptedStyleSheets = [
              ...document.adoptedStyleSheets,
              sheet,
            ]
          window.__codemcpCanvasWallpaperSheet = sheet
          style?.remove()
          style = null
        } catch {
          // Sites without constructed sheets can use the inline fallback.
        }
      }
      if (!window.__codemcpCanvasWallpaperSheet) {
        if (!style) {
          style = document.createElement("style")
          style.id = "codemcp-wallpaper"
          ;(document.head ?? document.documentElement).appendChild(style)
        }
        style.textContent = css
      }
      try {
        if (changed) {
          sessionStorage.setItem("codemcp-wallpaper-image", sourceImage)
        }
        sessionStorage.setItem(
          "codemcp-wallpaper-geometry",
          JSON.stringify([width, height, offsetX, offsetY])
        )
      } catch {
        // User wallpapers are optional session-scoped data.
      }
      return true
    } catch {
      return false
    }
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem("codemcp-canvas") || "null")
    if (Array.isArray(saved) && saved.length === 2) {
      window.__codemcpCanvas(...saved)
      if (saved[0] === true) {
        const image = sessionStorage.getItem("codemcp-wallpaper-image")
        const geometry = JSON.parse(
          sessionStorage.getItem("codemcp-wallpaper-geometry") || "null"
        )
        if (image && Array.isArray(geometry) && geometry.length === 4)
          window.__codemcpCanvasWallpaper(image, ...geometry)
      }
    }
  } catch {
    // A new browsing context starts without an appearance snapshot.
  }
})()
