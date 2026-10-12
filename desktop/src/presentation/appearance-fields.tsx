import type { LucideIcon } from "lucide-react"
import { Check, ChevronDown } from "lucide-react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import { CardDescription, CardTitle } from "@/components/ui/card"
import { DesktopColorPicker } from "@/components/ui/desktop-color-picker"
import { DesktopControlTrack } from "@/components/ui/desktop-control-track"
import { DesktopScrubber } from "@/components/ui/desktop-scrubber"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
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

import type { DemoControl } from "./default-presets"
import type { CanvasEffect } from "./model"

export function SectionTitle({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon
  title: string
  description: string
}) {
  return (
    <div className="flex min-w-0 items-start gap-3">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
        <Icon className="size-4 text-muted-foreground" />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </div>
    </div>
  )
}

export function SurfacePercentage({
  id,
  label,
  description,
  value,
  onChange,
}: {
  id: string
  label: string
  description: string
  value: number
  onChange: (value: number) => void
}) {
  return (
    <Field>
      <DesktopScrubber
        id={id}
        label={label}
        value={value}
        onValueChange={onChange}
        min={0}
        max={100}
        step={1}
        suffix="%"
      />
      <FieldDescription>{description}</FieldDescription>
    </Field>
  )
}

/** Preview the chosen wallpaper and glass material without starting a second GPU renderer. */
export function EffectParameter({
  effect,
  control,
  value,
  onChange,
}: {
  effect: CanvasEffect
  control: DemoControl
  value: string | number | boolean
  onChange: (value: string | number | boolean) => void
}) {
  const id = `desktop-effect-${effect}-${control.key}`
  if (control.key === "charset" && control.kind === "select") {
    return (
      <CharsetPopover
        id={id}
        control={control}
        value={String(value)}
        onChange={onChange}
      />
    )
  }
  if (control.kind === "boolean") {
    return (
      <Field>
        <DesktopSwitcher
          id={id}
          label={control.label}
          checked={Boolean(value)}
          onCheckedChange={onChange}
        />
      </Field>
    )
  }
  if (control.kind === "select") {
    return (
      <Field className="min-w-0">
        <DesktopControlTrack className="gap-2 pr-1">
          <FieldLabel
            htmlFor={id}
            className="min-w-0 flex-1 truncate text-xs font-medium"
          >
            {control.label}
          </FieldLabel>
          <Select value={String(value)} onValueChange={onChange}>
            <SelectTrigger
              id={id}
              aria-label={control.label}
              className="h-8! w-auto max-w-[65%] min-w-0 shrink-0 gap-2 border-0 bg-transparent px-2 text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {control.options?.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </DesktopControlTrack>
      </Field>
    )
  }
  if (control.kind === "color") {
    return (
      <Field>
        <DesktopColorPicker
          id={id}
          label={control.label}
          value={String(value)}
          onValueChange={onChange}
          defaultValue={String(control.default)}
        />
      </Field>
    )
  }
  const min = control.min ?? 0
  const max = control.max ?? 10
  const step = control.step ?? 0.1
  return (
    <Field>
      <DesktopScrubber
        id={id}
        label={control.label}
        value={Number(value)}
        onValueChange={onChange}
        min={min}
        max={max}
        step={step}
      />
    </Field>
  )
}

function CharsetPopover({
  id,
  control,
  value,
  onChange,
}: {
  id: string
  control: DemoControl
  value: string
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const selected = control.options?.find((option) => option.value === value)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          variant="outline"
          aria-label={control.label}
          aria-expanded={open}
          className="h-auto w-full min-w-0 justify-between gap-3 px-3 py-3 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-xs text-muted-foreground">
              {control.label}
            </span>
            <span className="block truncate text-sm font-medium">
              {selected?.label ?? value}
            </span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) min-w-44 gap-1 p-1.5"
      >
        {control.options?.map((option) => (
          <Button
            key={option.value}
            variant="ghost"
            size="sm"
            className="w-full justify-between"
            aria-pressed={value === option.value}
            onClick={() => {
              onChange(option.value)
              setOpen(false)
            }}
          >
            {option.label}
            {value === option.value ? <Check className="size-4" /> : null}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  )
}
