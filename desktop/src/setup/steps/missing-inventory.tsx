import { useStatusToast } from "../../shell/use-status-toast"

export function MissingInventory() {
  useStatusToast({
    id: "desktop-setup-missing-inventory",
    message: "Required runtime setup inventory is unavailable for this target.",
  })
  return null
}
