"use client"

import type { ComponentProps } from "react"
import { cn } from "cn"

/** Shared compact settings surface for scrubbing, toggles and color inputs. */
export function DesktopControlTrack({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      data-slot="desktop-control-track"
      className={cn(
        "relative flex h-9 w-full min-w-0 items-center gap-3 overflow-hidden rounded-lg bg-muted/60 px-3 transition-colors focus-within:ring-2 focus-within:ring-ring/40 hover:bg-muted/80",
        "has-[:disabled]:opacity-50 has-[[data-disabled]]:opacity-50",
        className
      )}
      {...props}
    />
  )
}
