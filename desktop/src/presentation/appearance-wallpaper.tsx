import { Check, ChevronDown, ImagePlus, Layers3, Palette } from "lucide-react"
import { useRef, useState } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { TabsContent } from "@/components/ui/tabs"

import { SectionTitle, SurfacePercentage } from "./appearance-fields"
import {
  saveCanvasBackground,
  useCanvasBackgroundUrl,
} from "./background-storage"
import {
  canvasBackgroundPresets,
  DEFAULT_CANVAS_BACKGROUND,
  isLocalCanvasBackground,
} from "./model"
import { useDesktopPresentation } from "./state"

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

export function AppearanceWallpaper() {
  const { preferences, update } = useDesktopPresentation()
  const fileInput = useRef<HTMLInputElement>(null)
  const [backgroundError, setBackgroundError] = useState("")
  const [backgroundBusy, setBackgroundBusy] = useState(false)
  const [presetsExpanded, setPresetsExpanded] = useState(false)
  const [recentsExpanded, setRecentsExpanded] = useState(false)
  const backgroundUrl = useCanvasBackgroundUrl(preferences.background)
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
  return (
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
                              selected={preferences.background === background}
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
                          (preset) => preset.src === preferences.background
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
                These settings affect cards, dialogs and floating menus, not the
                wallpaper, header or sidebar.
              </FieldDescription>
            </FieldGroup>
          </CardContent>
        </Card>
      </div>
    </TabsContent>
  )
}
