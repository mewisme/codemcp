import { Monitor, Sparkles } from "lucide-react"

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Field, FieldLabel } from "@/components/ui/field"

import { DesktopAppearancePage } from "./appearance-page"
import { type PresentationMode } from "./model"
import { useDesktopPresentation } from "./state"

const renderModes: Array<{ id: PresentationMode; label: string }> = [
  { id: "standard", label: "Standard" },
  { id: "canvas", label: "Canvas" },
]

/**
 * The header exposes only quick presentation controls. Detailed settings
 * belong to Appearance, where they have the space to remain fully visible.
 */
function QuickAppearanceControls() {
  const {
    preferences,
    update,
    effectiveRenderer,
    availableEffects,
    effectiveEffect,
  } = useDesktopPresentation()
  const effect = availableEffects.find((item) => item.id === effectiveEffect)

  const effectLabel =
    preferences.effect === "none"
      ? "Off"
      : effect
        ? `${effect.label} · ${effectiveRenderer === "webgpu" ? "WebGPU" : "WebGL"}`
        : "Unavailable"

  return (
    <Field className="gap-2">
      <FieldLabel className="flex items-center gap-2 text-sm">
        <Monitor className="size-4 text-muted-foreground" />
        Display mode
      </FieldLabel>
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        spacing={0}
        aria-label="Desktop display mode"
        value={preferences.mode}
        onValueChange={(mode) => {
          if (mode) update({ mode: mode as PresentationMode })
        }}
        className="grid w-full grid-cols-2"
      >
        {renderModes.map((mode) => (
          <ToggleGroupItem
            key={mode.id}
            value={mode.id}
            aria-label={mode.label}
            className="w-full min-w-0"
          >
            {mode.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {preferences.mode === "canvas" ? (
        <div className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Sparkles className="size-3.5" />
            Canvas effects
          </span>
          <span className="min-w-0 truncate font-medium" title={effectLabel}>
            {effectLabel}
          </span>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Standard desktop interface, without Canvas effects.
        </p>
      )}
    </Field>
  )
}

export function DesktopPresentationControls({
  compact = false,
}: {
  compact?: boolean
}) {
  return compact ? (
    <QuickAppearanceControls />
  ) : (
    <DesktopAppearancePage />
  )
}

export function DesktopPresentationSettings() {
  return <DesktopAppearancePage />
}
