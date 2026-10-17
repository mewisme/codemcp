import { createContext, useContext } from "react"

export type DesktopTitlebarSlots = {
  left: HTMLDivElement | null
  pageActions: HTMLDivElement | null
  pageLeading: HTMLDivElement | null
  right: HTMLDivElement | null
  headerPageActions?: HTMLDivElement | null
  setHeaderPageActions?: (node: HTMLDivElement | null) => void
  setPageLeading?: (node: HTMLDivElement | null) => void
  setPageTitle?: (title: { path: string; label: string } | null) => void
}

export const DesktopTitlebarSlotContext = createContext<DesktopTitlebarSlots>({
  left: null,
  pageActions: null,
  pageLeading: null,
  right: null,
})

// Portaled controls retain the SidebarProvider and bound runtime context.
export function useDesktopTitlebarSlots() {
  return useContext(DesktopTitlebarSlotContext)
}
