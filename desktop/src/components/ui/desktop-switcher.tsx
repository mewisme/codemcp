"use client"

import { cn } from "cn"

import { DesktopControlTrack } from "./desktop-control-track"
import { Switch } from "./switch"

/**
 * Same one-row material as DesktopScrubber, with an accessible native
 * Radix switch. Clicking the label toggles it without replacing switch
 * keyboard semantics.
 */
export function DesktopSwitcher({
  id,
  label,
  checked,
  onCheckedChange,
  disabled = false,
  className,
  ariaLabel,
}: {
  id: string
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  className?: string
  ariaLabel?: string
}) {
  return (
    <DesktopControlTrack
      data-slot="desktop-switcher"
      className={cn(disabled && "opacity-50", className)}
    >
      <label
        htmlFor={id}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-center text-xs font-medium text-foreground",
          disabled && "cursor-not-allowed"
        )}
      >
        <span className="truncate">{label}</span>
      </label>
      <span aria-hidden="true" className="text-xs text-muted-foreground">
        {checked ? "On" : "Off"}
      </span>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={ariaLabel ?? label}
      />
    </DesktopControlTrack>
  )
}
