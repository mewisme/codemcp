"use client"

import { cn } from "cn"
import { RotateCcw } from "lucide-react"
import { DesktopControlTrack } from "./desktop-control-track"
import { Button } from "./button"

/**
 * A compact, accessible native color picker with the same visual surface as
 * DesktopScrubber and DesktopSwitcher. The hexadecimal value is a display,
 * not a second editable input.
 */
export function DesktopColorPicker({
  id,
  label,
  value,
  onValueChange,
  defaultValue,
  disabled = false,
  className,
}: {
  id: string
  label: string
  value: string
  onValueChange: (color: string) => void
  defaultValue?: string
  disabled?: boolean
  className?: string
}) {
  const color = /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#ffffff"
  const automatic = !/^#[0-9a-fA-F]{6}$/.test(value)
  const canReset =
    defaultValue !== undefined &&
    value.toLowerCase() !== defaultValue.toLowerCase()

  return (
    <DesktopControlTrack
      data-slot="desktop-color-picker"
      className={cn(disabled && "opacity-50", className)}
    >
      <label
        htmlFor={id}
        className={cn(
          "min-w-0 flex-1 cursor-pointer truncate text-xs font-medium text-foreground",
          disabled && "cursor-not-allowed"
        )}
      >
        {label}
      </label>
      <output
        aria-label={`${label} color value`}
        className="min-w-0 shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
      >
        {value || "None"}
      </output>
      {canReset ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Reset ${label} to default`}
          title={`Reset to ${defaultValue || "None"}`}
          disabled={disabled}
          onClick={() => onValueChange(defaultValue)}
        >
          <RotateCcw />
        </Button>
      ) : null}
      <input
        id={id}
        aria-label={label}
        type="color"
        value={color}
        onChange={(event) => onValueChange(event.target.value)}
        disabled={disabled}
        className={cn(
          "size-7 shrink-0 cursor-pointer rounded-md border border-border bg-transparent p-0.5 disabled:cursor-not-allowed",
          automatic && "border-dashed opacity-60"
        )}
      />
    </DesktopControlTrack>
  )
}
