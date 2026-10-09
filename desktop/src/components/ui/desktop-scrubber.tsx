"use client"

import * as React from "react"
import { Slider as SliderPrimitive } from "radix-ui"
import { cn } from "cn"

import { DesktopControlTrack } from "./desktop-control-track"

/**
 * Compact in-track numeric control inspired by Canvas UI's demo Scrubber.
 * Radix owns pointer capture, range semantics, Home/End and arrow-key behavior.
 * The current value is read-only; pointer dragging and keyboard support are
 * handled by Radix. No editable number field is exposed.
 */
export function DesktopScrubber({
  id,
  label,
  value,
  onValueChange,
  min = 0,
  max = 100,
  step = 1,
  suffix = "",
  disabled = false,
  className,
}: {
  id: string
  label: string
  value: number
  onValueChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  suffix?: string
  disabled?: boolean
  className?: string
}) {
  const decimals = React.useMemo(() => {
    const fractional = String(step).split(".")[1]
    return fractional ? fractional.length : 0
  }, [step])
  const display = Number.isFinite(value)
    ? Number(value.toFixed(Math.min(decimals, 8)))
    : min

  return (
    <DesktopControlTrack
      data-slot="desktop-scrubber"
      className={cn("group/scrubber px-0", className)}
    >
      <SliderPrimitive.Root
        id={id}
        data-slot="desktop-scrubber-slider"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={[display]}
        disabled={disabled}
        onValueChange={(values) => {
          if (values[0] !== undefined) onValueChange(values[0])
        }}
        className="absolute inset-0 z-0 flex touch-none items-center select-none disabled:cursor-not-allowed"
      >
        <SliderPrimitive.Track className="relative h-full w-full overflow-hidden rounded-lg">
          <SliderPrimitive.Range className="absolute h-full bg-foreground/10" />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          aria-label={label}
          className="z-10 block h-4 w-1 rounded-full bg-foreground/80 opacity-0 transition-opacity group-hover/scrubber:opacity-35 focus-visible:opacity-100 focus-visible:outline-none disabled:pointer-events-none"
        />
      </SliderPrimitive.Root>
      <span
        aria-hidden="true"
        className="pointer-events-none relative z-10 min-w-0 flex-1 truncate pr-2 pl-3 text-xs font-medium text-foreground"
      >
        {label}
      </span>
      <div
        aria-hidden="true"
        className="pointer-events-none relative z-10 flex shrink-0 items-center gap-0.5 pr-3"
      >
        <output className="font-mono text-xs text-foreground tabular-nums">
          {display}
        </output>
        {suffix ? (
          <span aria-hidden="true" className="text-xs text-muted-foreground">
            {suffix}
          </span>
        ) : null}
      </div>
    </DesktopControlTrack>
  )
}
