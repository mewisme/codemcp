import type { CanvasEffect, DesktopPresentationPreferences } from "./model"

// Safe, content-independent visual companions for native ChatGPT. These are
// deliberately lightweight CSS animations, not the Desktop's GPU shaders:
// transferring GPU frames could leak captured Desktop/ChatGPT UI content.
export const webviewCanvasEffects = [
  "grid",
  "ripple",
  "clouds",
  "glitch",
  "vhs",
] as const satisfies readonly CanvasEffect[]

export type WebViewCanvasEffect = (typeof webviewCanvasEffects)[number] | "none"

export function supportsWebViewCanvasEffect(
  effect: CanvasEffect | "none"
): effect is Exclude<WebViewCanvasEffect, "none"> {
  return (webviewCanvasEffects as readonly string[]).includes(effect)
}

export function shouldSyncCanvasToWebView(
  preferences: DesktopPresentationPreferences
): boolean {
  return (
    preferences.mode === "canvas" && preferences.syncCanvasToWebView === true
  )
}

export function resolveWebViewCanvasEffect(
  preferences: DesktopPresentationPreferences,
  effectiveEffect: CanvasEffect | null
): WebViewCanvasEffect {
  if (
    !shouldSyncCanvasToWebView(preferences) ||
    !effectiveEffect ||
    !supportsWebViewCanvasEffect(effectiveEffect)
  ) {
    return "none"
  }
  return effectiveEffect
}
