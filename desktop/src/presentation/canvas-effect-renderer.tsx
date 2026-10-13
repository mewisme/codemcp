import { type ReactNode, Suspense } from "react"

import { CanvasEffectBoundary } from "./effect-boundary"

/** Shared lazy boundary: a missing renderer or effect always renders fallback. */
export function CanvasEffectRenderer({
  variantKey,
  fallback,
  onFailure,
  children,
}: {
  variantKey: string
  fallback: ReactNode
  onFailure: () => void
  children: ReactNode
}) {
  return (
    <CanvasEffectBoundary
      key={variantKey}
      fallback={fallback}
      onFailure={onFailure}
    >
      <Suspense fallback={fallback}>{children}</Suspense>
    </CanvasEffectBoundary>
  )
}
