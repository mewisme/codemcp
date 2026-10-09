import type {
  DialogCut,
  DrawerCut,
  SheetCut,
  TabsCut,
  ToastCut,
} from "@/lib/keyframery/engine"

export const DESKTOP_MOTION_STORAGE_KEY = "codemcp-desktop-motion-v1"

export interface DesktopMotionPreferences {
  enabled: boolean
  pace: number
  dialog: DialogCut
  sheet: SheetCut
  drawer: DrawerCut
  tabs: TabsCut
  toast: ToastCut
  responses: "on" | "none"
  icons: boolean
}

export const defaultDesktopMotion: Readonly<DesktopMotionPreferences> = {
  enabled: true,
  pace: 0.8,
  dialog: "fade",
  sheet: "slide",
  drawer: "none",
  tabs: "fade",
  toast: "cut-on-action",
  responses: "on",
  icons: true,
}

function oneOf<const T extends string>(
  candidate: unknown,
  options: readonly T[],
  fallback: T
): T {
  return typeof candidate === "string" && options.includes(candidate as T)
    ? (candidate as T)
    : fallback
}

export function parseDesktopMotionPreferences(
  value: unknown
): DesktopMotionPreferences {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ...defaultDesktopMotion }

  const record = value as Record<string, unknown>
  return {
    enabled:
      typeof record.enabled === "boolean"
        ? record.enabled
        : defaultDesktopMotion.enabled,
    icons:
      typeof record.icons === "boolean"
        ? record.icons
        : defaultDesktopMotion.icons,
    pace:
      typeof record.pace === "number" &&
      Number.isFinite(record.pace) &&
      record.pace >= 0.25 &&
      record.pace <= 2
        ? Math.round(record.pace * 100) / 100
        : defaultDesktopMotion.pace,
    dialog: oneOf(
      record.dialog,
      ["rack-focus", "punch-in", "fade", "none"],
      defaultDesktopMotion.dialog
    ),
    sheet: oneOf(
      record.sheet,
      ["slide-sink", "slide", "fade", "none"],
      defaultDesktopMotion.sheet
    ),
    drawer: oneOf(
      record.drawer,
      ["slide-sink", "none"],
      defaultDesktopMotion.drawer
    ),
    tabs: oneOf(
      record.tabs,
      ["j-cut", "whip", "fade", "none"],
      defaultDesktopMotion.tabs
    ),
    toast: oneOf(
      record.toast,
      ["cut-on-action", "none"],
      defaultDesktopMotion.toast
    ),
    responses: oneOf(
      record.responses,
      ["on", "none"],
      defaultDesktopMotion.responses
    ),
  }
}
