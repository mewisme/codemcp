import type { ReactNode } from "react"
import { createPortal } from "react-dom"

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
  const { pageActions } = useDesktopTitlebarSlots()
  const compact = Boolean(pageActions)
  const slot =
    pageActions ??
    (typeof document === "undefined"
      ? null
      : document.querySelector("[data-desktop-page-header-actions]"))

  const content = (
    <div
      data-desktop-page-actions
      data-desktop-page-actions-layout={compact ? "titlebar" : "header"}
      className={cn(
        "flex min-w-0 items-center justify-end gap-2",
        compact &&
          "gap-1 [&_[data-desktop-action-label]]:hidden! [&_[data-slot=badge]]:hidden [&_[data-slot=button]]:size-7! [&_[data-slot=button]]:gap-0! [&_[data-slot=button]]:px-0! [&_[data-slot=button]_svg]:size-3.5! [&_[data-slot=button][data-variant=outline]]:border-transparent! [&_[data-slot=button][data-variant=outline]]:bg-transparent! [&_[data-slot=button][data-variant=outline]]:hover:bg-muted!"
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
            {content}
          </div>
        ) : (
          content
        ),
        slot
      )
    : content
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
