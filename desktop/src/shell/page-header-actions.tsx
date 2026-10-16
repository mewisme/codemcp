import type { ComponentProps, ReactNode } from "react"
import { createPortal } from "react-dom"

import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

import { useDesktopTitlebarSlots } from "./titlebar-slots"

/**
 * Keep route-specific status and actions in the shared CM page header.
 * Standalone component tests can render the actions inline without a shell.
 */
export function DesktopPageHeaderActions({
  children,
}: {
  children: ReactNode
}) {
  const { pageActions, headerPageActions, setPageLeading } =
    useDesktopTitlebarSlots()
  const compact = Boolean(pageActions)
  const slot = pageActions ?? headerPageActions

  const content = (
    <div
      data-desktop-page-actions
      data-desktop-page-actions-layout={compact ? "titlebar" : "header"}
      className={cn(
        "flex min-w-0 items-center justify-start gap-2",
        compact &&
          "gap-1 [&_[data-desktop-action-label]]:hidden! [&_[data-slot=badge]]:hidden [&_[data-slot=button]_svg]:size-3.5!"
      )}
    >
      {children}
    </div>
  )
  return slot
    ? createPortal(
        compact ? (
          <div className="flex items-center gap-1">
            <Separator
              orientation="vertical"
              className="mx-1 h-4! self-center!"
              data-desktop-page-actions-separator
            />
            <div
              ref={setPageLeading}
              data-desktop-page-leading-actions
              className="flex shrink-0 items-center"
            />
            {content}
          </div>
        ) : (
          content
        ),
        slot
      )
    : content
}

/**
 * Route actions keep their original button size in the page header. In the
 * 36px titlebar they use a real icon-sized Button variant, not a CSS override
 * of the button's visual dimensions.
 */
export function DesktopPageActionButton({
  size,
  variant,
  ...props
}: ComponentProps<typeof Button>) {
  const { pageActions } = useDesktopTitlebarSlots()
  const compact = Boolean(pageActions)
  return (
    <Button
      {...props}
      size={compact ? "icon-sm" : size}
      variant={compact && variant === "outline" ? "ghost" : variant}
    />
  )
}

/** Keep icon-action tooltips scoped to the compact titlebar presentation. */
export function DesktopPageActionTooltip({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  const { pageActions } = useDesktopTitlebarSlots()
  if (!pageActions) return <>{children}</>
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
