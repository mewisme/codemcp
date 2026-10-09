import type { LucideIcon } from "lucide-react"
import { CardTitle, CardDescription } from "@/components/ui/card"
import { DesktopColorPicker } from "@/components/ui/desktop-color-picker"
import { DesktopScrubber } from "@/components/ui/desktop-scrubber"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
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
      <Field>
        <FieldLabel htmlFor={id}>{control.label}</FieldLabel>
        <Select value={String(value)} onValueChange={onChange}>
          <SelectTrigger id={id} className="w-full">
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
