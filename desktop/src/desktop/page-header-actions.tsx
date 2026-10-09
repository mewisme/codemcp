import { createPortal } from "react-dom"
import type { ReactNode } from "react"

/**
 * Keep route-specific status and actions in the shared CM page header.
 * Standalone component tests can render the actions inline without a shell.
 */
export function DesktopPageHeaderActions({
  children,
}: {
  children: ReactNode
}) {
  const slot =
    typeof document === "undefined"
      ? null
      : document.querySelector("[data-desktop-page-header-actions]")

  const content = (
    <div
      data-desktop-page-actions
      className="flex min-w-0 items-center justify-end gap-2"
    >
      {children}
    </div>
  )
  return slot ? createPortal(content, slot) : content
}
