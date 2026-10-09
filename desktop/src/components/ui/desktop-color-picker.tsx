"use client"

import { useCallback, useId, useRef, useState } from "react"
import { AnimatePresence } from "motion/react"
import { cn } from "cn"
import { RotateCcw } from "lucide-react"

import { ColorPopover } from "./canvas-demo-color-picker"
import { DesktopControlTrack } from "./desktop-control-track"
import { Button } from "./button"

/**
 * Canvas UI's perceptual color wheel, embedded in the compact Desktop
 * control row. The actual picker is portaled so Canvas/WebGPU containers and
 * overflow-clipped Settings cards cannot crop it.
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
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const popoverId = useId()
  const valid = /^#[0-9a-fA-F]{6}$/.test(value)
  const swatch = valid ? value : "#ffffff"
  const canReset =
    defaultValue !== undefined &&
    value.toLowerCase() !== defaultValue.toLowerCase()

  const close = useCallback(() => {
    setOpen(false)
    anchorRef.current?.focus({ preventScroll: true })
  }, [])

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
      <button
        id={id}
        ref={anchorRef}
        type="button"
        aria-label={`${label} color`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        disabled={disabled}
        onClick={() => setOpen((previous) => !previous)}
        className="inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-md outline-offset-2 transition-transform focus-visible:outline-2 focus-visible:outline-ring active:scale-95 disabled:cursor-not-allowed"
      >
        <span
          className="max-w-28 truncate font-mono text-xs text-muted-foreground tabular-nums"
          aria-label={`${label} color value`}
        >
          {value || "None"}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            "size-4.5 rounded-full border border-border/70",
            !valid && "border-dashed opacity-60"
          )}
          style={{ backgroundColor: swatch }}
        />
      </button>
      <AnimatePresence>
        {open && !disabled ? (
          <ColorPopover
            id={popoverId}
            anchorRef={anchorRef}
            value={swatch}
            onValueChange={onValueChange}
            onClose={close}
          />
        ) : null}
      </AnimatePresence>
    </DesktopControlTrack>
  )
}
