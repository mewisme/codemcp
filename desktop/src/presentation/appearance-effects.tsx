import {
  Check,
  ChevronsUpDown,
  Cpu,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react"
import { useState } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader } from "@/components/ui/card"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { SystemNoticeBanner } from "@/components/ui/localmode/system-notice-banner"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { TabsContent } from "@/components/ui/tabs"

import { EffectParameter, SectionTitle } from "./appearance-fields"
import { canvasCompatibilityChecking } from "./capabilities"
import { demoControls } from "./default-presets"
import {
  type CanvasEffect,
  canvasEffectGroups,
  type CanvasRenderer,
} from "./model"
import { useDesktopPresentation } from "./state"

export function AppearanceEffects() {
  const {
    preferences,
    update,
    effectiveRenderer,
    webgpu,
    webgl2,
    htmlInCanvas,
    reducedMotion,
    availableEffects,
    effectiveEffect,
  } = useDesktopPresentation()
  const [effectOpen, setEffectOpen] = useState(false)
  const effect = availableEffects.find((item) => item.id === effectiveEffect)
  const controls = effectiveEffect ? demoControls[effectiveEffect] : []
  const overrides = effectiveEffect
    ? (preferences.options[effectiveEffect] ?? {})
    : {}
  const checking = canvasCompatibilityChecking({ webgl2, webgpu, htmlInCanvas })
  const setControl = (key: string, value: string | number | boolean) => {
    if (!effectiveEffect) return
    update({
      options: {
        ...preferences.options,
        [effectiveEffect]: { ...overrides, [key]: value },
      },
    })
  }
  return (
    <TabsContent value="effects" className="min-w-0">
      <div className="grid min-w-0 items-start gap-4 2xl:grid-cols-[minmax(0,1.45fr)_minmax(18rem,0.85fr)]">
        <Card size="sm" className="2xl:col-start-2 2xl:row-start-1">
          <CardHeader>
            <SectionTitle
              icon={Cpu}
              title="Rendering"
              description="Graphics acceleration and Canvas animation."
            />
          </CardHeader>
          <CardContent>
            <FieldGroup className="gap-5">
              <Field>
                <FieldLabel htmlFor="desktop-canvas-renderer">
                  Renderer
                </FieldLabel>
                <Select
                  value={preferences.renderer}
                  onValueChange={(value) =>
                    update({ renderer: value as CanvasRenderer })
                  }
                >
                  <SelectTrigger
                    id="desktop-canvas-renderer"
                    className="w-full"
                  >
                    <SelectValue placeholder="Choose a renderer" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="auto">
                        Auto · Canvas UI WebGL default
                      </SelectItem>
                      <SelectItem value="webgl">Standard · WebGL</SelectItem>
                      {webgpu === "available" ? (
                        <SelectItem value="webgpu">
                          WebGPU · accelerated
                        </SelectItem>
                      ) : null}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <FieldDescription className="flex flex-wrap items-center gap-2">
                  <span>Active:</span>
                  <StatusBadge
                    tone={
                      preferences.effect === "none"
                        ? "neutral"
                        : !availableEffects.length
                          ? checking
                            ? "info"
                            : "warn"
                          : "success"
                    }
                  >
                    {preferences.effect === "none"
                      ? "Not required"
                      : !availableEffects.length
                        ? checking
                          ? "Checking"
                          : "No compatible renderer"
                        : effectiveRenderer === "webgpu"
                          ? "WebGPU"
                          : "WebGL"}
                  </StatusBadge>
                  {preferences.effect !== "none" &&
                  preferences.renderer !== "webgl" &&
                  webgpu === "checking" ? (
                    <span>Checking optional WebGPU support…</span>
                  ) : null}
                </FieldDescription>
              </Field>
              <Separator />
              <Field>
                <DesktopSwitcher
                  id="desktop-canvas-animate"
                  label="Animate effects"
                  checked={preferences.animate}
                  onCheckedChange={(animate) => update({ animate })}
                  ariaLabel="Animate Canvas effects"
                />
                <FieldDescription>
                  Pause animation while preserving the selected effect.
                </FieldDescription>
              </Field>
              {preferences.renderer !== "webgl" && webgpu === "unavailable" ? (
                <SystemNoticeBanner
                  kind="info"
                  message="WebGPU is unavailable in this WebView. Canvas uses its WebGL alternative."
                  className="max-w-none"
                />
              ) : null}
              {webgl2 === "unavailable" && effectiveRenderer === "webgl" ? (
                <SystemNoticeBanner
                  kind="capability-unavailable"
                  message="WebGL2 is unavailable. Effects are available when another usable renderer is detected."
                  className="max-w-none"
                />
              ) : null}
              {htmlInCanvas === "unavailable" ? (
                <SystemNoticeBanner
                  kind="info"
                  message="This WebView cannot fully render Canvas effects because HTML-in-Canvas is unavailable. Unsupported effects are hidden."
                  className="max-w-none"
                />
              ) : null}
              {reducedMotion ? (
                <SystemNoticeBanner
                  kind="info"
                  message="Animation is paused because Reduce motion is enabled in system settings."
                  className="max-w-none"
                />
              ) : null}
            </FieldGroup>
          </CardContent>
        </Card>
        <Card size="sm" className="2xl:col-start-1 2xl:row-start-1">
          <CardHeader>
            <SectionTitle
              icon={Sparkles}
              title="Canvas effects"
              description="Choose how the workspace responds to your input."
            />
            <CardAction>
              <Badge variant="outline">
                {availableEffects.length} compatible effects
              </Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-5">
            <Field>
              <FieldLabel htmlFor="desktop-canvas-effect">
                Canvas effect
              </FieldLabel>
              <Popover open={effectOpen} onOpenChange={setEffectOpen}>
                <PopoverTrigger asChild>
                  <Button
                    id="desktop-canvas-effect"
                    role="combobox"
                    aria-label="Canvas effect"
                    aria-expanded={effectOpen}
                    variant="outline"
                    className="w-full justify-between"
                  >
                    {preferences.effect === "none"
                      ? "None"
                      : (effect?.label ?? "Select an effect")}
                    <ChevronsUpDown className="size-4 opacity-60" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  className="w-[var(--radix-popover-trigger-width)] p-0"
                  align="start"
                >
                  <Command>
                    <CommandInput
                      placeholder="Search Canvas effects…"
                      aria-label="Search Canvas effects"
                    />
                    <CommandList>
                      <CommandEmpty>No compatible effects found.</CommandEmpty>
                      <CommandGroup heading="General">
                        <CommandItem
                          value="None"
                          onSelect={() => {
                            update({ effect: "none" })
                            setEffectOpen(false)
                          }}
                        >
                          <span className="min-w-0 flex-1 truncate text-left">
                            None
                          </span>
                          {preferences.effect === "none" ? (
                            <Check className="ml-auto size-4 shrink-0" />
                          ) : null}
                        </CommandItem>
                      </CommandGroup>
                      {canvasEffectGroups
                        .filter((group) =>
                          availableEffects.some((item) => item.group === group)
                        )
                        .map((group) => (
                          <CommandGroup key={group} heading={group}>
                            {availableEffects
                              .filter((item) => item.group === group)
                              .map((item) => (
                                <CommandItem
                                  key={item.id}
                                  value={item.label}
                                  className="w-full min-w-0"
                                  onSelect={() => {
                                    update({
                                      effect: item.id as CanvasEffect,
                                    })
                                    setEffectOpen(false)
                                  }}
                                >
                                  <span className="min-w-0 flex-1 truncate text-left">
                                    {item.label}
                                  </span>
                                  {effectiveEffect === item.id ? (
                                    <Check className="ml-auto size-4 shrink-0" />
                                  ) : null}
                                </CommandItem>
                              ))}
                          </CommandGroup>
                        ))}
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
              <FieldDescription>
                {preferences.effect === "none"
                  ? "No animation or shader. Wallpaper and Surface material settings remain active."
                  : (effect?.description ??
                    "No compatible GPU effect is available.")}
              </FieldDescription>
            </Field>
            {effectiveEffect ? (
              <>
                <Separator />
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
                      <SlidersHorizontal className="size-4 text-muted-foreground" />
                    </div>
                    <div className="flex min-w-0 flex-col gap-1">
                      <h3 className="text-sm font-semibold">Effect settings</h3>
                      <p className="text-xs text-muted-foreground">
                        Fine-tune {effect?.label ?? "the effect"}. Values are
                        saved per effect.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline">{controls.length} settings</Badge>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!Object.keys(overrides).length}
                      onClick={() => {
                        const options = { ...preferences.options }
                        delete options[effectiveEffect]
                        update({ options })
                      }}
                    >
                      <RotateCcw data-icon="inline-start" />
                      Reset
                    </Button>
                  </div>
                </div>
                <FieldGroup className="gap-3 md:grid md:grid-cols-2 md:items-start md:gap-3">
                  {controls.map((control) => (
                    <EffectParameter
                      key={control.key}
                      effect={effectiveEffect}
                      control={control}
                      value={overrides[control.key] ?? control.default}
                      onChange={(value) => setControl(control.key, value)}
                    />
                  ))}
                </FieldGroup>
              </>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </TabsContent>
  )
}
