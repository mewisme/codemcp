// Runs at document start in primary and managed-agent WebViews. The Desktop
// controls the theme using WebView2 media emulation; this script never changes
// ChatGPT's theme, DOM classes, or account preferences.
;(() => {
  window.__codemcpCanvas = (canvas, transparency) => {
    if (location.origin !== "https://chatgpt.com") return false
    window.__codemcpCanvasEnabled = canvas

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
        window.__codemcpCanvasEffect?.("none", false)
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
        // ChatGPT's workspace shell owns its own opaque backgrounds rather
        // than inheriting --main-surface-primary. Clearing only html/body
        // leaves a solid sheet across the whole native WebView.
        `[class*="FullHeightPageSurfaceLayout-"]{background-color:transparent!important}` +
        `main[class*="MainContentSurface-"]{background-color:rgba(${base},${alpha})!important}` +
        `div.sidebar-navigation:not([class*="ConversationSidebar-"]){background-color:rgba(${sidebar},${alpha})!important}` +
        `:root{--main-surface-primary:rgba(${base},${alpha})!important;` +
        `--main-surface-secondary:rgba(${elevated},${raised})!important;` +
        `--main-surface-tertiary:rgba(${elevated},${raised})!important;` +
        `--sidebar-surface-primary:rgba(${sidebar},${alpha})!important;` +
        `--sidebar-surface-secondary:rgba(${secondary},${raised})!important;` +
        `--sidebar-surface-tertiary:rgba(${secondary},${raised})!important;` +
        `--codemcp-canvas-main-tint:rgba(${base},${alpha});` +
        `--codemcp-canvas-sidebar-tint:rgba(${sidebar},${alpha});` +
        `--codemcp-canvas-raised-tint:rgba(${elevated},${raised})}` +
        // Recent ChatGPT builds paint composer, header actions, and the
        // thread's bottom scrim with independent opaque CSS modules or a
        // direct bg-surface utility. They do not use the main surface tokens.
        // Limit these overrides to actual painted surfaces (not every input,
        // button, hover utility, or primary Send action) so controls remain
        // readable and their semantic state/contrast is preserved.
        `[class*="ComposerLayoutRoot-"],[class~="bg-surface"],[class~="browser:bg-surface"]{background-color:var(--codemcp-canvas-raised-tint)!important}` +
        // The conversation thread has a separate bottom scrim and gradient.
        // Remove those overlays so the area behind (not inside) the input
        // displays exactly the same wallpaper and tint as the conversation.
        `[class~="group/thread-scroll-layout"] [class~="pointer-events-none"][class~="absolute"][class~="inset-x-0"][class~="-top-8"]{background-color:transparent!important;background-image:none!important}` +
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

  // Small, content-independent native companions for selected Desktop
  // effects. Never capture or transfer Desktop frames to chatgpt.com:
  // several Canvas UI shaders render the Desktop DOM itself.
  window.__codemcpCanvasEffect = (effect, animate) => {
    if (location.origin !== "https://chatgpt.com") return false
    const allowed = ["none", "grid", "ripple", "clouds", "glitch", "vhs"]
    if (!allowed.includes(effect) || typeof animate !== "boolean") return false
    if (effect !== "none" && !window.__codemcpCanvasEnabled) return false

    const clear = () => {
      if (
        window.__codemcpCanvasEffectSheet &&
        "adoptedStyleSheets" in document
      ) {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (sheet) => sheet !== window.__codemcpCanvasEffectSheet
        )
      }
      window.__codemcpCanvasEffectSheet = undefined
      document.getElementById("codemcp-canvas-effect")?.remove()
    }
    if (effect === "none") {
      clear()
      try {
        sessionStorage.removeItem("codemcp-canvas-effect")
      } catch {
        // Session persistence is optional.
      }
      return true
    }
    if (!document.documentElement) {
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          if (window.__codemcpCanvasEnabled)
            window.__codemcpCanvasEffect(effect, animate)
        },
        { once: true }
      )
      return true
    }

    const main = 'main[class*="MainContentSurface-"]'
    const sidebar =
      'div.sidebar-navigation:not([class*="ConversationSidebar-"])'
    const overlay = `${main}::after,${sidebar}::after`
    // CSS is scoped to the large native surfaces, never body or arbitrary
    // message bubbles. Opacity stays low enough for readable ChatGPT text.
    const appearances = {
      grid:
        "background-image:linear-gradient(90deg,rgba(154,186,255,.38) 1px,transparent 1px)," +
        "linear-gradient(rgba(154,186,255,.38) 1px,transparent 1px);" +
        "background-size:44px 44px;animation-name:codemcp-webview-grid;",
      ripple:
        "background-image:repeating-radial-gradient(circle at 48% 52%," +
        "transparent 0 24px,rgba(148,205,255,.54) 26px 27px,transparent 29px 54px);" +
        "background-size:110% 110%;animation-name:codemcp-webview-ripple;",
      clouds:
        "background-image:radial-gradient(ellipse at 30% 40%,rgba(180,207,250,.45),transparent 60%)," +
        "radial-gradient(ellipse at 75% 58%,rgba(147,190,255,.38),transparent 65%);" +
        "background-size:130% 130%;animation-name:codemcp-webview-clouds;",
      glitch:
        "background-image:repeating-linear-gradient(0deg,rgba(50,185,255,.38) 0 1px," +
        "transparent 2px 7px),linear-gradient(110deg,transparent 35%,rgba(244,90,181,.32) 50%,transparent 65%);" +
        "background-size:100% 100%,170% 100%;animation-name:codemcp-webview-glitch;",
      vhs:
        "background-image:repeating-linear-gradient(0deg,transparent 0 3px,rgba(255,255,255,.29) 4px 5px)," +
        "linear-gradient(0deg,transparent 30%,rgba(147,194,255,.38) 50%,transparent 65%);" +
        "background-size:100% 100%,100% 180%;animation-name:codemcp-webview-vhs;",
    }
    const css =
      `${main},${sidebar}{position:relative!important}` +
      `${overlay}{content:"";position:absolute;inset:0;pointer-events:none;` +
      `z-index:0;opacity:.23;background-repeat:repeat;` +
      `animation-duration:9s;animation-timing-function:linear;animation-iteration-count:infinite;` +
      `${appearances[effect]}${animate ? "" : "animation:none!important;"} }` +
      "@keyframes codemcp-webview-grid{to{background-position:44px 44px}}" +
      "@keyframes codemcp-webview-ripple{50%{background-size:140% 140%;opacity:.12}}" +
      "@keyframes codemcp-webview-clouds{50%{background-position:35% 10%;opacity:.34}}" +
      "@keyframes codemcp-webview-glitch{25%{background-position:5px 0,100% 0}75%{background-position:-7px 0,0 0}}" +
      "@keyframes codemcp-webview-vhs{to{background-position:0 0,0 160%}}" +
      `@media(prefers-reduced-motion:reduce){${overlay}{animation:none!important}}`
    let style = document.getElementById("codemcp-canvas-effect")
    if (
      "adoptedStyleSheets" in document &&
      typeof CSSStyleSheet !== "undefined" &&
      typeof CSSStyleSheet.prototype.replaceSync === "function"
    ) {
      try {
        const sheet = window.__codemcpCanvasEffectSheet ?? new CSSStyleSheet()
        sheet.replaceSync(css)
        if (!document.adoptedStyleSheets.includes(sheet))
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
        window.__codemcpCanvasEffectSheet = sheet
        style?.remove()
        style = null
      } catch {
        // Sites without constructable stylesheets can use the inline fallback.
      }
    }
    if (!window.__codemcpCanvasEffectSheet) {
      if (!style) {
        style = document.createElement("style")
        style.id = "codemcp-canvas-effect"
        ;(document.head ?? document.documentElement).appendChild(style)
      }
      style.textContent = css
    }
    try {
      sessionStorage.setItem(
        "codemcp-canvas-effect",
        JSON.stringify([effect, animate])
      )
    } catch {
      // Live effects do not depend on sessionStorage.
    }
    return true
  }

  window.__codemcpCanvasWallpaperClear = () => {
    window.__codemcpCanvasWallpaperRevision =
      (window.__codemcpCanvasWallpaperRevision ?? 0) + 1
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
    if (!window.__codemcpCanvasEnabled) return false
    const revision = (window.__codemcpCanvasWallpaperRevision ?? 0) + 1
    window.__codemcpCanvasWallpaperRevision = revision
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
        () => {
          if (
            revision === window.__codemcpCanvasWallpaperRevision &&
            window.__codemcpCanvasEnabled
          )
            void window.__codemcpCanvasWallpaper(
              sourceImage,
              width,
              height,
              offsetX,
              offsetY
            )
        },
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
        // Turning off Canvas or replacing the wallpaper while the image is
        // decoding must not restore a stale backdrop after cleanup.
        if (
          revision !== window.__codemcpCanvasWallpaperRevision ||
          !window.__codemcpCanvasEnabled
        ) {
          if (newUrl.startsWith("blob:")) URL.revokeObjectURL(newUrl)
          return false
        }
        if (window.__codemcpCanvasWallpaperObjectUrl?.startsWith("blob:"))
          URL.revokeObjectURL(window.__codemcpCanvasWallpaperObjectUrl)
        window.__codemcpCanvasWallpaperObjectUrl = newUrl
        window.__codemcpCanvasWallpaperImage = sourceImage
      }
      if (
        revision !== window.__codemcpCanvasWallpaperRevision ||
        !window.__codemcpCanvasEnabled
      )
        return false
      const source = window.__codemcpCanvasWallpaperObjectUrl
      // Both offsets are relative to the Desktop Canvas background, not the
      // native child's own viewport. This avoids restarting the wallpaper at
      // the WebView's top-left when the user resizes or moves the panels.
      // Painting only the html canvas is insufficient on Windows WebView2:
      // the translucent child surfaces can be composited against the native
      // backing layer instead of that image. Paint the same backdrop on the
      // full-height ChatGPT layout so its children blend with the wallpaper
      // within the same rendering surface.
      const base = (selector) =>
        `${selector}{background-image:url("${source}")!important;` +
        `background-size:${width}px ${height}px!important;` +
        `background-position:${offsetX}px ${offsetY}px!important;` +
        `background-attachment:fixed!important;` +
        `background-repeat:no-repeat!important}`
      // The alpha-only color of a child WebView surface can be blended with
      // black by WebView2 even when an ancestor has a wallpaper. Composite
      // the wallpaper *and* translucent tint into each painted surface.
      const blended = (selector, tint) =>
        `${selector}{background-image:` +
        `linear-gradient(var(${tint},transparent),var(${tint},transparent)),url("${source}")!important;` +
        `background-size:100% 100%,${width}px ${height}px!important;` +
        `background-position:0 0,${offsetX}px ${offsetY}px!important;` +
        `background-attachment:scroll,fixed!important;` +
        `background-repeat:no-repeat!important}`
      const css =
        base('html,[class*="FullHeightPageSurfaceLayout-"]') +
        blended(
          'main[class*="MainContentSurface-"]',
          "--codemcp-canvas-main-tint"
        ) +
        blended(
          'div.sidebar-navigation:not([class*="ConversationSidebar-"])',
          "--codemcp-canvas-sidebar-tint"
        )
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
        const effect = JSON.parse(
          sessionStorage.getItem("codemcp-canvas-effect") || "null"
        )
        if (
          Array.isArray(effect) &&
          effect.length === 2 &&
          typeof effect[0] === "string" &&
          typeof effect[1] === "boolean"
        )
          window.__codemcpCanvasEffect(...effect)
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
