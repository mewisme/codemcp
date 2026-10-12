import {
  Check,
  ChevronDown,
  ChevronsUpDown,
  Cpu,
  ImagePlus,
  Layers3,
  Monitor,
  Palette,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react"
import { useRef, useState } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader } from "@/components/ui/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { DesktopControlTrack } from "@/components/ui/desktop-control-track"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field"
import { SystemNoticeBanner } from "@/components/ui/localmode/system-notice-banner"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

import {
  DesktopMotionInteractionSettings,
  DesktopMotionSettings,
} from "../motion/controls"
import {
  EffectParameter,
  SectionTitle,
  SurfacePercentage,
} from "./appearance-fields"
import {
  saveCanvasBackground,
  useCanvasBackgroundUrl,
} from "./background-storage"
import { canvasCompatibilityChecking } from "./capabilities"
import { demoControls } from "./default-presets"
import {
  canvasBackgroundPresets,
  type CanvasEffect,
  canvasEffectGroups,
  type CanvasRenderer,
  DEFAULT_CANVAS_BACKGROUND,
  type HeaderLayout,
  isLocalCanvasBackground,
  type PresentationMode,
} from "./model"
import { useDesktopPresentation } from "./state"
import {
  supportsWebViewCanvasEffect,
  webviewCanvasEffects,
} from "./webview-effect-sync"

const renderModes: Array<{ id: PresentationMode; label: string }> = [
  { id: "standard", label: "Standard" },
  { id: "canvas", label: "Canvas" },
]

function RecentBackground({
  background,
  index,
  selected,
  disabled,
  onSelect,
}: {
  background: string
  index: number
  selected: boolean
  disabled: boolean
  onSelect: (background: string) => void
}) {
  const source = useCanvasBackgroundUrl(background)
  const label =
    canvasBackgroundPresets.find((preset) => preset.src === background)
      ?.label ?? `Local image ${index + 1}`

  return (
    <Button
      type="button"
      variant="outline"
      aria-label={`Use recent ${label}`}
      aria-pressed={selected}
      disabled={disabled || !source}
      onClick={() => onSelect(background)}
      className="h-auto min-w-0 flex-col items-stretch gap-1.5 rounded-xl p-1.5 text-left"
    >
      <span className="relative overflow-hidden rounded-lg bg-muted">
        {source ? (
          <img
            src={source}
            alt=""
            draggable={false}
            loading="lazy"
            className="aspect-video w-full object-cover"
          />
        ) : (
          <span className="flex aspect-video items-center justify-center text-xs text-muted-foreground">
            Unavailable
          </span>
        )}
        {selected ? (
          <span className="absolute top-1 right-1 rounded-full bg-primary p-1 text-primary-foreground">
            <Check className="size-3" />
          </span>
        ) : null}
      </span>
      <span className="w-full truncate px-1 text-xs">{label}</span>
    </Button>
  )
}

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
  const [effectOpen, setEffectOpen] = useState(false)
  const [presetsExpanded, setPresetsExpanded] = useState(false)
  const [recentsExpanded, setRecentsExpanded] = useState(false)
  const [detailTab, setDetailTab] = useState<
    "general" | "wallpaper" | "effects"
  >("general")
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
      const background = await saveCanvasBackground(file)
      update({ background })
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
      <Tabs
        value={canvas ? detailTab : "general"}
        onValueChange={(value) => setDetailTab(value as typeof detailTab)}
        className="min-w-0 gap-4"
      >
        <ScrollArea className="w-full min-w-0 pb-1">
          <TabsList
            variant="line"
            aria-label="Appearance categories"
            className="h-auto w-max min-w-full justify-start gap-3"
          >
            <TabsTrigger value="general" className="flex-none shrink-0 px-3">
              General
            </TabsTrigger>
            {canvas ? (
              <>
                <TabsTrigger
                  value="wallpaper"
                  className="flex-none shrink-0 px-3"
                >
                  Wallpaper & surfaces
                </TabsTrigger>
                <TabsTrigger
                  value="effects"
                  className="flex-none shrink-0 px-3"
                >
                  Effects & rendering
                </TabsTrigger>
              </>
            ) : null}
          </TabsList>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
        <TabsContent value="general" className="min-w-0">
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
                      <DesktopControlTrack data-desktop-display-mode>
                        <FieldTitle
                          id="desktop-display-mode-label"
                          className="min-w-0 flex-1 truncate text-xs"
                        >
                          Desktop display mode
                        </FieldTitle>
                        <ToggleGroup
                          type="single"
                          variant="outline"
                          size="sm"
                          spacing={0}
                          aria-labelledby="desktop-display-mode-label"
                          value={preferences.mode}
                          onValueChange={(mode) => {
                            if (mode) update({ mode: mode as PresentationMode })
                          }}
                          className="ml-auto shrink-0"
                        >
                          {renderModes.map((mode) => (
                            <ToggleGroupItem
                              key={mode.id}
                              value={mode.id}
                              aria-label={mode.label}
                              className="min-w-20"
                            >
                              {mode.label}
                            </ToggleGroupItem>
                          ))}
                        </ToggleGroup>
                      </DesktopControlTrack>
                      <FieldDescription>
                        {canvas
                          ? "Canvas enables wallpaper and glass surfaces, with optional visual effects."
                          : "Standard uses the native shadcn interface without GPU effects."}
                      </FieldDescription>
                    </Field>
                    <Separator />
                    <Field>
                      <DesktopControlTrack data-desktop-header-layout>
                        <FieldTitle
                          id="desktop-header-layout-label"
                          className="min-w-0 flex-1 truncate text-xs"
                        >
                          Desktop header layout
                        </FieldTitle>
                        <ToggleGroup
                          type="single"
                          variant="outline"
                          size="sm"
                          spacing={0}
                          aria-labelledby="desktop-header-layout-label"
                          value={preferences.headerLayout}
                          onValueChange={(headerLayout) => {
                            if (headerLayout)
                              update({
                                headerLayout: headerLayout as HeaderLayout,
                              })
                          }}
                          className="ml-auto shrink-0"
                        >
                          <ToggleGroupItem value="header" aria-label="Header">
                            Header
                          </ToggleGroupItem>
                          <ToggleGroupItem
                            value="titlebar"
                            aria-label="Titlebar"
                          >
                            Titlebar
                          </ToggleGroupItem>
                        </ToggleGroup>
                      </DesktopControlTrack>
                      <FieldDescription>
                        {preferences.headerLayout === "titlebar"
                          ? "Place the Desktop navigation controls in the window titlebar."
                          : "Keep a dedicated header below the window titlebar."}
                      </FieldDescription>
                    </Field>
                    <Separator />
                    <Field>
                      <DesktopSwitcher
                        id="desktop-canvas-sync-webview"
                        label="Sync Canvas to ChatGPT"
                        checked={preferences.syncCanvasToWebView}
                        onCheckedChange={(syncCanvasToWebView) =>
                          update({ syncCanvasToWebView })
                        }
                        ariaLabel="Sync Canvas to ChatGPT WebView"
                      />
                      <FieldDescription>
                        Theme always follows CodeMCP on primary and subagent
                        WebViews. When enabled, Canvas mirrors wallpaper,
                        transparent surfaces, and supported visual effects to
                        both primary and managed-agent ChatGPT WebViews.
                      </FieldDescription>
                      {canvas && preferences.syncCanvasToWebView && (
                        <FieldDescription>
                          {effectiveEffect &&
                          !supportsWebViewCanvasEffect(effectiveEffect)
                            ? "The selected effect has no WebView companion yet; wallpaper and glass surfaces still sync."
                            : `Effect companions: ${webviewCanvasEffects.join(", ")}.`}
                        </FieldDescription>
                      )}
                    </Field>
                    <Separator />
                    <Field>
                      <DesktopSwitcher
                        id="desktop-compact-page-header"
                        label="Compact page headers"
                        checked={preferences.compactPageHeader}
                        onCheckedChange={(compactPageHeader) =>
                          update({ compactPageHeader })
                        }
                        ariaLabel="Compact page headers"
                      />
                      <FieldDescription>
                        Reduce the height of page title headers while keeping
                        essential page information visible.
                      </FieldDescription>
                    </Field>
                  </FieldGroup>
                </CardContent>
              </Card>
              <DesktopMotionInteractionSettings />
            </div>
            <DesktopMotionSettings transitionsOnly />
          </div>
        </TabsContent>
        {canvas ? (
          <TabsContent value="wallpaper" className="min-w-0">
            <div className="grid min-w-0 items-start gap-4">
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
                      <div className="flex min-w-0 items-center gap-3 rounded-lg border bg-muted/25 p-2.5">
                        <span className="flex aspect-video w-20 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
                          {backgroundUrl ? (
                            <img
                              src={backgroundUrl}
                              alt=""
                              draggable={false}
                              className="size-full object-cover"
                            />
                          ) : (
                            <ImagePlus className="size-4 text-muted-foreground" />
                          )}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="text-xs text-muted-foreground">
                            Active background
                          </span>
                          <span className="truncate text-sm font-medium">
                            {canvasBackgroundPresets.find(
                              (preset) => preset.src === preferences.background
                            )?.label ?? "Local image"}
                          </span>
                        </span>
                        <Badge variant="outline" className="shrink-0">
                          Selected
                        </Badge>
                      </div>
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
                          }}
                        >
                          Use default
                        </Button>
                      </div>
                      {preferences.recentBackgrounds.length > 0 ? (
                        <Collapsible
                          open={recentsExpanded}
                          onOpenChange={setRecentsExpanded}
                          className="flex min-w-0 flex-col gap-2"
                        >
                          <CollapsibleTrigger asChild>
                            <Button
                              type="button"
                              variant="outline"
                              className="group w-full justify-between"
                            >
                              Recents
                              <ChevronDown className="transition-transform group-data-[state=open]:rotate-180" />
                            </Button>
                          </CollapsibleTrigger>
                          <CollapsibleContent id="desktop-canvas-background-recents">
                            <div
                              role="group"
                              aria-label="Recent backgrounds"
                              className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2"
                            >
                              {preferences.recentBackgrounds.map(
                                (background, index) => (
                                  <RecentBackground
                                    key={background}
                                    background={background}
                                    index={index}
                                    selected={
                                      preferences.background === background
                                    }
                                    disabled={backgroundBusy}
                                    onSelect={(value) => {
                                      update({ background: value })
                                      setBackgroundError("")
                                    }}
                                  />
                                )
                              )}
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      ) : null}
                      <Collapsible
                        open={presetsExpanded}
                        onOpenChange={setPresetsExpanded}
                        className="flex min-w-0 flex-col gap-2"
                      >
                        <CollapsibleTrigger asChild>
                          <Button
                            type="button"
                            variant="outline"
                            className="group w-full justify-between"
                          >
                            Default backgrounds
                            <ChevronDown className="transition-transform group-data-[state=open]:rotate-180" />
                          </Button>
                        </CollapsibleTrigger>
                        <CollapsibleContent id="desktop-canvas-background-presets">
                          <RadioGroup
                            aria-label="Default backgrounds"
                            value={
                              canvasBackgroundPresets.some(
                                (preset) =>
                                  preset.src === preferences.background
                              )
                                ? preferences.background
                                : ""
                            }
                            onValueChange={(background) => {
                              update({ background })
                              setBackgroundError("")
                            }}
                            className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-3"
                          >
                            {canvasBackgroundPresets.map((preset, index) => {
                              const selected =
                                preferences.background === preset.src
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
                                    {preset.src ===
                                    DEFAULT_CANVAS_BACKGROUND ? (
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
                                    <span className="truncate">
                                      {preset.label}
                                    </span>
                                  </span>
                                </label>
                              )
                            })}
                          </RadioGroup>
                        </CollapsibleContent>
                      </Collapsible>
                    </Field>
                    <SurfacePercentage
                      id="desktop-canvas-background-blur"
                      label="Background image blur"
                      description="0% keeps the wallpaper sharp; 100% applies a 24px blur. Surface materials remain unchanged."
                      value={preferences.backgroundBlur}
                      onChange={(backgroundBlur) => update({ backgroundBlur })}
                    />
                    {isLocalCanvasBackground(preferences.background) &&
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
                          <StatusBadge tone="success">Active</StatusBadge>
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
                    <p className="text-xs text-muted-foreground">
                      Unsplash backgrounds require an internet connection.
                    </p>
                  </FieldGroup>
                </CardContent>
              </Card>
              <Card size="sm">
                <CardHeader>
                  <SectionTitle
                    icon={Layers3}
                    title="Surface material"
                    description="Tune the glass treatment across the interface."
                  />
                </CardHeader>
                <CardContent>
                  <FieldGroup className="gap-4 lg:grid lg:grid-cols-2 lg:items-start">
                    <SurfacePercentage
                      id="desktop-canvas-surface-transparency"
                      label="Surface transparency"
                      description="0% is opaque; 100% lets the background show through."
                      value={preferences.surfaceTransparency}
                      onChange={(surfaceTransparency) =>
                        update({ surfaceTransparency })
                      }
                    />
                    <SurfacePercentage
                      id="desktop-canvas-surface-blur"
                      label="Surface blur"
                      description="0% is sharp; 100% applies a 32px background blur."
                      value={preferences.surfaceBlur}
                      onChange={(surfaceBlur) => update({ surfaceBlur })}
                    />
                    <FieldDescription className="lg:col-span-2">
                      These settings affect cards, dialogs and floating menus,
                      not the wallpaper, header or sidebar.
                    </FieldDescription>
                  </FieldGroup>
                </CardContent>
              </Card>
            </div>
          </TabsContent>
        ) : null}
        {canvas ? (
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
                            <SelectItem value="webgl">
                              Standard · WebGL
                            </SelectItem>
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
                            <CommandEmpty>
                              No compatible effects found.
                            </CommandEmpty>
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
                                availableEffects.some(
                                  (item) => item.group === group
                                )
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
                            <h3 className="text-sm font-semibold">
                              Effect settings
                            </h3>
                            <p className="text-xs text-muted-foreground">
                              Fine-tune {effect?.label ?? "the effect"}. Values
                              are saved per effect.
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant="outline">
                            {controls.length} settings
                          </Badge>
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
        ) : null}
      </Tabs>
      <p className="px-1 text-xs text-muted-foreground">
        Appearance is saved on this Desktop. It does not change runtime
        settings, agent execution or your ChatGPT profile.
      </p>
    </section>
  )
}
