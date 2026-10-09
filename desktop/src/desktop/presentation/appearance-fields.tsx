import type { LucideIcon } from "lucide-react"
import { CardTitle, CardDescription } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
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
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <FieldDescription>{description}</FieldDescription>
      <div className="flex items-center gap-3">
        <Slider
          aria-label={label}
          min={0}
          max={100}
          step={1}
          value={[value]}
          onValueChange={(values) => {
            if (values[0] !== undefined) onChange(values[0])
          }}
          className="min-w-0 flex-1"
        />
        <div className="flex shrink-0 items-center gap-1">
          <Input
            id={id}
            aria-label={`${label} percentage`}
            type="number"
            min={0}
            max={100}
            step={1}
            value={value}
            onChange={(event) => {
              const next = event.target.valueAsNumber
              if (Number.isFinite(next) && next >= 0 && next <= 100) {
                onChange(next)
              }
            }}
            className="w-18"
          />
          <span className="text-xs text-muted-foreground">%</span>
        </div>
      </div>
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
      <Field orientation="horizontal">
        <FieldLabel htmlFor={id}>{control.label}</FieldLabel>
        <Switch id={id} checked={Boolean(value)} onCheckedChange={onChange} />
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
        <FieldLabel htmlFor={id}>{control.label}</FieldLabel>
        <div className="flex items-center gap-2">
          <Input
            id={id}
            type="color"
            className="h-9 w-14 shrink-0 p-1"
            value={
              /^#[0-9a-fA-F]{6}$/.test(String(value))
                ? String(value)
                : "#ffffff"
            }
            onChange={(event) => onChange(event.target.value)}
          />
          <Input
            aria-label={`${control.label} value`}
            value={String(value)}
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
      </Field>
    )
  }
  const min = control.min ?? 0
  const max = control.max ?? 10
  const step = control.step ?? 0.1
  return (
    <Field>
      <FieldLabel htmlFor={id}>{control.label}</FieldLabel>
      <div className="flex items-center gap-3">
        <Slider
          aria-label={control.label}
          min={min}
          max={max}
          step={step}
          value={[Number(value)]}
          onValueChange={(values) => {
            if (values[0] !== undefined) onChange(values[0])
          }}
          className="min-w-0 flex-1"
        />
        <Input
          id={id}
          type="number"
          min={min}
          max={max}
          step={step}
          value={Number(value)}
          onChange={(event) => {
            const next = event.target.valueAsNumber
            if (Number.isFinite(next) && next >= min && next <= max) {
              onChange(next)
            }
          }}
          className="w-20 shrink-0"
        />
      </div>
    </Field>
  )
}
