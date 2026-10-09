import { useRef, useState } from "react"
import {
  Activity,
  Check,
  Cpu,
  ImagePlus,
  Layers3,
  Monitor,
  Palette,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react"
import { SegmentedModePicker } from "@/components/ui/localmode/segmented-mode-picker"
import { SystemNoticeBanner } from "@/components/ui/localmode/system-notice-banner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader } from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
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
import { DesktopMotionSettings } from "../motion/controls"
import {
  LOCAL_CANVAS_BACKGROUND,
  clearCanvasBackground,
  saveCanvasBackground,
  useCanvasBackgroundUrl,
} from "./background-storage"
import { demoControls } from "./default-presets"
import {
  EffectParameter,
  SectionTitle,
  SurfacePercentage,
} from "./appearance-fields"
import {
  canvasBackgroundPresets,
  canvasEffectGroups,
  DEFAULT_CANVAS_BACKGROUND,
  type CanvasEffect,
  type CanvasRenderer,
  type PresentationMode,
} from "./model"
import { canvasCompatibilityChecking } from "./capabilities"
import { useDesktopPresentation } from "./state"

const renderModes: Array<{ id: PresentationMode; label: string }> = [
  { id: "standard", label: "Standard" },
  { id: "canvas", label: "Canvas" },
]

export function DesktopAppearancePage() {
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
  const fileInput = useRef<HTMLInputElement>(null)
  const [backgroundError, setBackgroundError] = useState("")
  const [backgroundBusy, setBackgroundBusy] = useState(false)
  const backgroundUrl = useCanvasBackgroundUrl(preferences.background)
  const canvas = preferences.mode === "canvas"
  const effect = availableEffects.find((item) => item.id === effectiveEffect)
  const controls = effectiveEffect ? demoControls[effectiveEffect] : []
  const overrides = effectiveEffect
    ? (preferences.options[effectiveEffect] ?? {})
    : {}
  const checking = canvasCompatibilityChecking({ webgl2, webgpu, htmlInCanvas })

  const chooseBackground = async (file: File | undefined) => {
    if (!file) return
    setBackgroundBusy(true)
    setBackgroundError("")
    try {
      await saveCanvasBackground(file)
      update({ background: LOCAL_CANVAS_BACKGROUND })
    } catch (error) {
      setBackgroundError(
        error instanceof Error ? error.message : "Could not save the image."
      )
    } finally {
      setBackgroundBusy(false)
    }
  }
  const setControl = (key: string, value: string | number | boolean) => {
    if (!effectiveEffect) return
    update({
      options: {
        ...preferences.options,
        [effectiveEffect]: {
          ...overrides,
          [key]: value,
        },
      },
    })
  }

  return (
    <section
      data-desktop-appearance-page
      className="flex min-w-0 flex-col gap-4"
    >
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <Card size="sm">
            <CardHeader>
              <SectionTitle
                icon={Monitor}
                title="Display mode"
                description="Choose the presentation layer for this Desktop."
              />
            </CardHeader>
            <CardContent>
              <FieldGroup className="gap-3">
                <Field>
                  <FieldLabel>Desktop display mode</FieldLabel>
                  <SegmentedModePicker
                    aria-label="Desktop display mode"
                    items={renderModes}
                    selectedId={preferences.mode}
                    onSelect={(mode) => update({ mode })}
                  />
                  <FieldDescription>
                    {canvas
                      ? "Canvas adds interactive visual effects while keeping every Desktop control accessible."
                      : "Standard uses the native shadcn interface without GPU effects."}
                  </FieldDescription>
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>

          {canvas ? (
            <Card size="sm">
              <CardHeader>
                <SectionTitle
                  icon={Palette}
                  title="Wallpaper"
                  description="Choose a wallpaper or use a local image."
                />
              </CardHeader>
              <CardContent>
                <FieldGroup className="gap-4">
                  <Field>
                    <FieldLabel htmlFor="desktop-canvas-background">
                      Screen background
                    </FieldLabel>
                    <RadioGroup
                      aria-label="Default backgrounds"
                      value={
                        canvasBackgroundPresets.some(
                          (preset) => preset.src === preferences.background
                        )
                          ? preferences.background
                          : ""
                      }
                      onValueChange={(background) => {
                        update({ background })
                        setBackgroundError("")
                      }}
                      className="grid grid-cols-2 gap-3"
                    >
                      {canvasBackgroundPresets.map((preset, index) => {
                        const selected = preferences.background === preset.src
                        const id = `desktop-canvas-preset-${index}`
                        return (
                          <label
                            key={preset.src}
                            htmlFor={id}
                            data-selected={selected}
                            className="group relative cursor-pointer overflow-hidden rounded-xl border bg-card p-1.5 transition-colors hover:border-primary/50 has-data-checked:border-primary has-data-checked:ring-1 has-data-checked:ring-primary/40"
                          >
                            <div className="relative overflow-hidden rounded-lg">
                              <img
                                src={preset.src}
                                alt=""
                                draggable={false}
                                loading="lazy"
                                className="aspect-video w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                              />
                              {preset.src === DEFAULT_CANVAS_BACKGROUND ? (
                                <Badge
                                  variant="secondary"
                                  className="absolute bottom-2 left-2 border border-border/50 bg-background/85 text-[10px]"
                                >
                                  Default
                                </Badge>
                              ) : null}
                              {selected ? (
                                <span
                                  aria-hidden="true"
                                  className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm"
                                >
                                  <Check className="size-3.5" />
                                </span>
                              ) : null}
                            </div>
                            <span className="flex min-w-0 items-center gap-2 px-1 pt-2 pb-1 text-xs">
                              <RadioGroupItem
                                id={id}
                                value={preset.src}
                                aria-label={preset.label}
                              />
                              <span className="truncate">{preset.label}</span>
                            </span>
                          </label>
                        )
                      })}
                    </RadioGroup>
                  </Field>
                  <SurfacePercentage
                    id="desktop-canvas-background-blur"
                    label="Background image blur"
                    description="0% keeps the wallpaper sharp; 100% applies a 24px blur. Card materials remain unchanged."
                    value={preferences.backgroundBlur}
                    onChange={(backgroundBlur) => update({ backgroundBlur })}
                  />
                  {preferences.background === LOCAL_CANVAS_BACKGROUND &&
                  backgroundUrl ? (
                    <div className="overflow-hidden rounded-lg border">
                      <img
                        src={backgroundUrl}
                        alt="Screen background preview"
                        className="aspect-[16/7] w-full object-cover"
                      />
                      <div className="flex items-center justify-between gap-2 px-3 py-2">
                        <span className="text-xs text-muted-foreground">
                          Your image
                        </span>
                        <Badge variant="outline">Active</Badge>
                      </div>
                    </div>
                  ) : null}
                  <input
                    ref={fileInput}
                    id="desktop-canvas-background"
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/avif,image/gif"
                    className="sr-only"
                    onChange={(event) => {
                      void chooseBackground(event.target.files?.[0])
                      event.target.value = ""
                    }}
                  />
                  {backgroundError ? (
                    <p role="alert" className="text-xs text-destructive">
                      {backgroundError}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      Unsplash backgrounds require an internet connection.
                    </span>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={backgroundBusy}
                        onClick={() => fileInput.current?.click()}
                      >
                        <ImagePlus data-icon="inline-start" />
                        Choose image
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={
                          backgroundBusy ||
                          preferences.background === DEFAULT_CANVAS_BACKGROUND
                        }
                        onClick={() => {
                          update({ background: DEFAULT_CANVAS_BACKGROUND })
                          setBackgroundError("")
                          void clearCanvasBackground().catch(() => {})
                        }}
                      >
                        Use default
                      </Button>
                    </div>
                  </div>
                </FieldGroup>
              </CardContent>
            </Card>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          {canvas ? (
            <>
              <Card size="sm">
                <CardHeader>
                  <SectionTitle
                    icon={Layers3}
                    title="Card material"
                    description="Tune the glass treatment across the interface."
                  />
                </CardHeader>
                <CardContent>
                  <FieldGroup className="gap-6">
                    <SurfacePercentage
                      id="desktop-canvas-card-transparency"
                      label="Card transparency"
                      description="0% is opaque; 100% lets the background show through."
                      value={preferences.cardTransparency}
                      onChange={(cardTransparency) =>
                        update({ cardTransparency })
                      }
                    />
                    <Separator />
                    <SurfacePercentage
                      id="desktop-canvas-card-blur"
                      label="Card blur"
                      description="0% is sharp; 100% applies a 32px background blur."
                      value={preferences.cardBlur}
                      onChange={(cardBlur) => update({ cardBlur })}
                    />
                    <FieldDescription>
                      These settings affect cards only, not the wallpaper,
                      header or sidebar.
                    </FieldDescription>
                  </FieldGroup>
                </CardContent>
              </Card>

              <Card size="sm">
                <CardHeader>
                  <SectionTitle
                    icon={Cpu}
                    title="Rendering"
                    description="Graphics acceleration and motion preferences."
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
                            <SelectItem value="webgl">
                              Standard · WebGL
                            </SelectItem>
                            <SelectItem value="webgpu">
                              WebGPU · accelerated
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                      <FieldDescription className="flex flex-wrap items-center gap-2">
                        <span>Active:</span>
                        <Badge variant="outline">
                          {!availableEffects.length
                            ? checking
                              ? "Checking"
                              : "No compatible renderer"
                            : effectiveRenderer === "webgpu"
                              ? "WebGPU"
                              : "WebGL"}
                        </Badge>
                        {preferences.renderer !== "webgl" &&
                        webgpu === "checking" ? (
                          <span>Checking optional WebGPU support…</span>
                        ) : null}
                      </FieldDescription>
                    </Field>
                    <Separator />
                    <Field orientation="horizontal">
                      <div className="flex min-w-0 flex-col gap-1">
                        <FieldLabel htmlFor="desktop-canvas-animate">
                          Animate effects
                        </FieldLabel>
                        <FieldDescription>
                          Pause animation while preserving the selected effect.
                        </FieldDescription>
                      </div>
                      <Switch
                        id="desktop-canvas-animate"
                        checked={preferences.animate}
                        onCheckedChange={(animate) => update({ animate })}
                        aria-label="Animate Canvas effects"
                      />
                    </Field>
                    {preferences.renderer !== "webgl" &&
                    webgpu === "unavailable" ? (
                      <SystemNoticeBanner
                        kind="info"
                        message="WebGPU is unavailable in this WebView. Canvas uses its WebGL alternative."
                        className="max-w-none"
                      />
                    ) : null}
                    {webgl2 === "unavailable" &&
                    effectiveRenderer === "webgl" ? (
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
            </>
          ) : (
            <Card size="sm">
              <CardHeader>
                <SectionTitle
                  icon={Activity}
                  title="Simple by default"
                  description="Your Desktop uses the familiar native visual style."
                />
              </CardHeader>
              <CardContent>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Switch to Canvas to personalize the wallpaper, glass surfaces
                  and interactive effects. Your previous Canvas settings are
                  preserved.
                </p>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      {canvas ? (
        <Card size="sm">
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
            {availableEffects.length > 0 ? (
              <Field>
                <FieldLabel htmlFor="desktop-canvas-effect">
                  Canvas effect
                </FieldLabel>
                <Select
                  value={effectiveEffect ?? ""}
                  onValueChange={(value) =>
                    update({ effect: value as CanvasEffect })
                  }
                >
                  <SelectTrigger
                    id="desktop-canvas-effect"
                    className="w-full sm:max-w-md"
                  >
                    <SelectValue placeholder="Select an effect" />
                  </SelectTrigger>
                  <SelectContent>
                    {canvasEffectGroups
                      .filter((group) =>
                        availableEffects.some((item) => item.group === group)
                      )
                      .map((group) => (
                        <SelectGroup key={group}>
                          <SelectLabel>{group}</SelectLabel>
                          {availableEffects
                            .filter((item) => item.group === group)
                            .map((item) => (
                              <SelectItem key={item.id} value={item.id}>
                                {item.label}
                              </SelectItem>
                            ))}
                        </SelectGroup>
                      ))}
                  </SelectContent>
                </Select>
                <FieldDescription>{effect?.description}</FieldDescription>
              </Field>
            ) : (
              <SystemNoticeBanner
                kind="info"
                message={
                  checking
                    ? "Checking Canvas rendering support in this WebView…"
                    : "No fully supported Canvas effects are available in this WebView. Wallpaper and glass settings remain available."
                }
                className="max-w-none"
              />
            )}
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
                <FieldGroup className="gap-5 md:grid md:grid-cols-2 md:items-start md:gap-x-8 md:gap-y-6">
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
      ) : null}
      <DesktopMotionSettings />
      <p className="px-1 text-xs text-muted-foreground">
        Appearance is saved on this Desktop. It does not change runtime
        settings, agent execution or your ChatGPT profile.
      </p>
    </section>
  )
}
