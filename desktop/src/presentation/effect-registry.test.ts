import { describe, expect, it } from "vitest"

import { demoControls, resolveDemoProps } from "./default-presets"
import { canvasEffects } from "./effect-catalog"
import { components } from "./effect-registry"

describe("Canvas effect registry", () => {
  it("keeps every catalog effect backed by stable lazy WebGL and WebGPU variants", () => {
    const catalogIds = canvasEffects.map((effect) => effect.id).sort()
    expect(Object.keys(components).sort()).toEqual(catalogIds)
    expect(Object.keys(demoControls)).toEqual(
      expect.arrayContaining(catalogIds)
    )

    for (const effect of canvasEffects) {
      const variants = components[effect.id]
      expect(Object.keys(variants).sort()).toEqual(["webgl", "webgpu"])
      expect(variants.webgl.$$typeof).toBe(Symbol.for("react.lazy"))
      expect(variants.webgpu.$$typeof).toBe(Symbol.for("react.lazy"))
      expect(demoControls[effect.id].length).toBeGreaterThan(0)
      expect(resolveDemoProps(effect.id, {})).toBeDefined()
    }
  })
})
