import { GripVertical, Sparkles } from "lucide-react"
import { useRef } from "react"

import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"

import { useNativeSurfacePlacement } from "./use-native-surface-placement"

// WebViews are native children, not React DOM descendants. This rectangle is intentionally empty.
export function NativeSurfaceRegion({
  surfaceId,
  active,
  obscured,
  label,
  emptyDescription,
  resizePreview = false,
  revealNonce = 0,
  keepVisible = false,
  onNativeReady,
}: {
  surfaceId?: string
  active: boolean
  obscured: boolean
  label: string
  emptyDescription?: string
  resizePreview?: boolean
  revealNonce?: number
  keepVisible?: boolean
  onNativeReady?: (surfaceId: string) => void
}) {
  const element = useRef<HTMLDivElement>(null)
  useNativeSurfacePlacement({
    element,
    surfaceId,
    active,
    obscured,
    resizePreview,
    revealNonce,
    keepVisible,
    onNativeReady,
  })

  return (
    <div
      ref={element}
      data-native-surface={surfaceId ?? "unattached"}
      aria-label={label}
      className={
        surfaceId
          ? "relative min-h-0 flex-1 overflow-hidden bg-transparent"
          : "relative min-h-0 flex-1 overflow-hidden rounded-lg border bg-background shadow-xs"
      }
    >
      {!surfaceId && (
        <Empty className="h-full min-h-[15rem] border-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Sparkles />
            </EmptyMedia>
            <EmptyTitle>Native ChatGPT surface unavailable</EmptyTitle>
            <EmptyDescription>
              {emptyDescription ??
                "Attach a supported Desktop runtime and complete ChatGPT setup. Native surfaces are created by the Go runtime."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {surfaceId && (resizePreview || obscured) && (
        <div
          aria-hidden="true"
          data-native-resize-preview={resizePreview ? surfaceId : undefined}
          data-native-occlusion-preview={
            obscured && !resizePreview ? surfaceId : undefined
          }
          data-desktop-surface="glass"
          className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-lg border border-border/70 bg-card px-4 text-center text-muted-foreground"
        >
          {resizePreview && <GripVertical className="size-5 opacity-60" />}
          <span className="max-w-full truncate text-sm font-medium text-foreground">
            {label}
          </span>
          {resizePreview && (
            <span className="text-xs">Release to resize WebView</span>
          )}
        </div>
      )}
    </div>
  )
}
