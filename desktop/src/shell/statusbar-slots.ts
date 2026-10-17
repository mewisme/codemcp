import { createContext, useContext } from "react"

export const DesktopStatusBarLeftSlotContext =
  createContext<HTMLDivElement | null>(null)

export function useDesktopStatusBarLeftSlot() {
  return useContext(DesktopStatusBarLeftSlotContext)
}
