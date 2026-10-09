import { ArrowUpRight, Monitor, Sparkles } from "lucide-react"

import { SegmentedModePicker } from "@/components/ui/localmode/segmented-mode-picker"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Separator } from "@/components/ui/separator"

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
function QuickAppearanceControls({
  onOpenAppearance,
}: {
  onOpenAppearance?: () => void
}) {
  const {
    preferences,
    update,
    effectiveRenderer,
    availableEffects,
    effectiveEffect,
  } = useDesktopPresentation()
  const effect = availableEffects.find((item) => item.id === effectiveEffect)

  return (
    <FieldGroup className="gap-4">
      <Field>
        <FieldLabel className="flex items-center gap-2">
          <Monitor className="size-4" />
          Display mode
        </FieldLabel>
        <SegmentedModePicker
          aria-label="Desktop display mode"
          items={renderModes}
          selectedId={preferences.mode}
          onSelect={(mode) => update({ mode })}
        />
        <FieldDescription>
          {preferences.mode === "canvas"
            ? "Canvas adds interactive effects to the Desktop shell."
            : "Standard keeps the familiar native interface."}
        </FieldDescription>
      </Field>
      {preferences.mode === "canvas" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            <Sparkles data-icon="inline-start" />
            {preferences.effect === "none"
              ? "None"
              : (effect?.label ?? "No compatible effect")}
          </Badge>
          <Badge variant="secondary">
            {preferences.effect === "none"
              ? "No renderer"
              : effectiveRenderer === "webgpu"
                ? "WebGPU"
                : "WebGL"}
          </Badge>
        </div>
      ) : null}
      {onOpenAppearance ? (
        <>
          <Separator />
          <Button type="button" variant="outline" onClick={onOpenAppearance}>
            Open appearance settings
            <ArrowUpRight data-icon="inline-end" />
          </Button>
        </>
      ) : null}
    </FieldGroup>
  )
}

export function DesktopPresentationControls({
  compact = false,
  onOpenAppearance,
}: {
  compact?: boolean
  onOpenAppearance?: () => void
}) {
  return compact ? (
    <QuickAppearanceControls onOpenAppearance={onOpenAppearance} />
  ) : (
    <DesktopAppearancePage />
  )
}

export function DesktopPresentationSettings() {
  return <DesktopAppearancePage />
}
