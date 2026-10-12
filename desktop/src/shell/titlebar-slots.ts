import { createContext, useContext } from "react"

export type DesktopTitlebarSlots = {
  left: HTMLDivElement | null
  pageActions: HTMLDivElement | null
  right: HTMLDivElement | null
}

export const DesktopTitlebarSlotContext = createContext<DesktopTitlebarSlots>({
  left: null,
  pageActions: null,
  right: null,
})

// Portaled controls retain the SidebarProvider and bound runtime context.
export function useDesktopTitlebarSlots() {
  return useContext(DesktopTitlebarSlotContext)
}
