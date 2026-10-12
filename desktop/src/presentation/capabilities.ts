import {
  type CanvasEffect,
  canvasEffects,
  type CanvasRenderer,
  type WebGPUCapability,
} from "./model"

export type CanvasCapabilityStatus = "checking" | "available" | "unavailable"
export type CanvasEngine = "webgl" | "webgpu"

export interface CanvasCapabilities {
  webgl2: CanvasCapabilityStatus
  webgpu: WebGPUCapability
  htmlInCanvas: CanvasCapabilityStatus
}

/**
 * Every installed full-screen Canvas UI effect captures DOM descendants with
 * the experimental HTML-in-Canvas API. Without that API an effect only renders
 * a partial fallback, which must not be advertised as supported in Desktop.
 * Runtime shader failures are additionally scoped to the effect/renderer pair.
 */
export function compatibleCanvasVariant(
  effect: CanvasEffect,
  renderer: CanvasRenderer,
  capabilities: CanvasCapabilities,
  failedVariants: ReadonlySet<string> = new Set()
): CanvasEngine | null {
  if (capabilities.htmlInCanvas !== "available") return null

  const webgl =
    capabilities.webgl2 === "available" &&
    !failedVariants.has(`${effect}:webgl`)
  const webgpu =
    capabilities.webgpu === "available" &&
    !failedVariants.has(`${effect}:webgpu`)

  // An effect is eligible only if DOM capture and a GPU backend both work.
  if (renderer === "webgpu") {
    if (webgpu) return "webgpu"
    if (webgl) return "webgl"
    return null
  }
  if (webgl) return "webgl"
  if (webgpu) return "webgpu"
  return null
}

export function compatibleCanvasEffects(
  renderer: CanvasRenderer,
  capabilities: CanvasCapabilities,
  failedVariants: ReadonlySet<string> = new Set()
) {
  return canvasEffects.filter(
    (effect) =>
      compatibleCanvasVariant(
        effect.id,
        renderer,
        capabilities,
        failedVariants
      ) !== null
  )
}

export function canvasCompatibilityChecking(capabilities: CanvasCapabilities) {
  return (
    capabilities.htmlInCanvas === "checking" ||
    (capabilities.htmlInCanvas === "available" &&
      capabilities.webgl2 !== "available" &&
      capabilities.webgpu !== "available" &&
      (capabilities.webgl2 === "checking" ||
        capabilities.webgpu === "checking"))
  )
}
