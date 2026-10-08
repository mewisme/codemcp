import { Cpu, Monitor, Palette, Sparkles } from "lucide-react"

import { SegmentedModePicker } from "@/components/ui/localmode/segmented-mode-picker"
import { SystemNoticeBanner } from "@/components/ui/localmode/system-notice-banner"
import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"

import {
  canvasEffects,
  type CanvasEffect,
  type CanvasRenderer,
  type PresentationMode,
} from "./model"
import { useDesktopPresentation } from "./state"

const renderModes: Array<{ id: PresentationMode; label: string }> = [
  { id: "standard", label: "Standard" },
  { id: "canvas", label: "Canvas" },
]

export function DesktopPresentationControls({
  compact = false,
}: {
  compact?: boolean
}) {
  const {
    preferences,
    update,
    webgpu,
    webgl2,
    effectiveRenderer,
    reducedMotion,
  } = useDesktopPresentation()

  return (
    <FieldGroup className={compact ? "gap-4" : "gap-5"}>
      <Field>
        <FieldLabel className="flex items-center gap-2">
          <Monitor className="size-4" />
          Display mode
        </FieldLabel>
        <div className="flex min-w-0">
          <SegmentedModePicker
            aria-label="Desktop display mode"
            items={renderModes}
            selectedId={preferences.mode}
            onSelect={(mode) => update({ mode })}
          />
        </div>
        <FieldDescription>
          Standard uses the existing UI. Canvas adds a GPU-rendered visual layer
          while leaving all controls native to React.
        </FieldDescription>
      </Field>

      {preferences.mode === "canvas" ? (
        <>
          <Separator />
          <Field>
            <FieldLabel htmlFor="desktop-canvas-effect">
              <Sparkles className="size-4" /> Canvas effect
              <Badge variant="outline">{canvasEffects.length} effects</Badge>
            </FieldLabel>
            <Select
              value={preferences.effect}
              onValueChange={(value) =>
                update({ effect: value as CanvasEffect })
              }
            >
              <SelectTrigger id="desktop-canvas-effect" className="w-full">
                <SelectValue placeholder="Select an effect" />
              </SelectTrigger>
              <SelectContent>
                {(["Spatial", "Signal", "Material"] as const).map((group) => (
                  <SelectGroup key={group}>
                    <SelectLabel>{group}</SelectLabel>
                    {canvasEffects
                      .filter((effect) => effect.group === group)
                      .map((effect) => (
                        <SelectItem key={effect.id} value={effect.id}>
                          {effect.label}
                        </SelectItem>
                      ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              {
                canvasEffects.find((item) => item.id === preferences.effect)
                  ?.description
              }
            </FieldDescription>
          </Field>

          <Field>
            <FieldLabel htmlFor="desktop-canvas-renderer">
              <Cpu className="size-4" /> Renderer
            </FieldLabel>
            <Select
              value={preferences.renderer}
              onValueChange={(value) =>
                update({ renderer: value as CanvasRenderer })
              }
            >
              <SelectTrigger id="desktop-canvas-renderer" className="w-full">
                <SelectValue placeholder="Choose a renderer" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="auto">Auto · prefer WebGPU</SelectItem>
                  <SelectItem value="webgl">Standard · WebGL</SelectItem>
                  <SelectItem value="webgpu">WebGPU · accelerated</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            <FieldDescription className="flex flex-wrap items-center gap-2">
              <span>Active renderer:</span>
              <Badge variant="outline">
                {effectiveRenderer === "webgpu" ? "WebGPU" : "WebGL"}
              </Badge>
              {preferences.renderer !== "webgl" && webgpu === "checking" ? (
                <span>Checking WebGPU…</span>
              ) : null}
            </FieldDescription>
          </Field>

          <Field orientation="horizontal">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="desktop-canvas-animate">
                Animate effects
              </FieldLabel>
              <FieldDescription>
                Pause GPU animation without leaving Canvas mode. The visual
                treatment remains visible.
              </FieldDescription>
            </div>
            <Switch
              id="desktop-canvas-animate"
              checked={preferences.animate}
              onCheckedChange={(animate) => update({ animate })}
              aria-label="Animate Canvas effects"
            />
          </Field>

          {preferences.renderer !== "webgl" && webgpu === "unavailable" ? (
            <SystemNoticeBanner
              kind="info"
              message="WebGPU is not available in this WebView. Canvas mode uses the matching standard WebGL effect instead."
              className="max-w-none"
            />
          ) : null}
          {webgl2 === "unavailable" && effectiveRenderer === "webgl" ? (
            <SystemNoticeBanner
              kind="capability-unavailable"
              message="WebGL2 is unavailable in this WebView. Canvas mode keeps the matching static effect artwork instead of a blank canvas."
              className="max-w-none"
            />
          ) : null}
          {reducedMotion ? (
            <SystemNoticeBanner
              kind="info"
              message="Canvas animation is paused because Reduce motion is enabled in system accessibility settings."
              className="max-w-none"
            />
          ) : null}
        </>
      ) : null}
    </FieldGroup>
  )
}

export function DesktopPresentationSettings() {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Palette className="size-4" /> Appearance & rendering
        </CardTitle>
        <CardDescription>
          Visual preferences are local to this Desktop. They never change Go
          runtime configuration, agent execution or the ChatGPT profile.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <DesktopPresentationControls />
      </CardContent>
    </Card>
  )
}
