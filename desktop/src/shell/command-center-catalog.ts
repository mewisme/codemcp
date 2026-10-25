import {
  Laptop,
  LayoutPanelTop,
  Menu,
  Moon,
  Palette,
  RefreshCw,
  Server,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Sun,
} from "lucide-react"

import type { RuntimeTargetView } from "../native/runtime"
import type { DesktopPresentationPreferences } from "../presentation/model"
import type { DesktopCommand } from "./command-center-model"
import type { DesktopRoutePath } from "./layout-state"
import { navigation, pageDescriptions } from "./navigation-model"
import type { SettingsSection } from "./settings-model"

export type DesktopCommandCatalogInput = {
  activePath: string
  runtimeTargets: RuntimeTargetView[]
  selectedRuntimeTargetId: string
  sidebarOpen: boolean
  preferences: Pick<DesktopPresentationPreferences, "mode" | "headerLayout">
  theme: string | undefined
  setTheme: (value: "light" | "dark" | "system") => void
  updatePresentation: (next: Partial<DesktopPresentationPreferences>) => void
  onNavigate: (path: DesktopRoutePath) => void
  onRefreshRuntime: () => void
  onSelectRuntimeTarget: (targetId: string) => void
  onToggleSidebar: () => void
  onOpenSettings: (section: SettingsSection) => void
  developerModeEnabled?: boolean
}

/** One discoverable Desktop command registry; shell callbacks remain the action owners. */
export function createDesktopCommands({
  activePath,
  runtimeTargets,
  selectedRuntimeTargetId,
  sidebarOpen,
  preferences,
  theme,
  setTheme,
  updatePresentation,
  onNavigate,
  onRefreshRuntime,
  onSelectRuntimeTarget,
  onToggleSidebar,
  onOpenSettings,
  developerModeEnabled = false,
}: DesktopCommandCatalogInput): DesktopCommand[] {
  return [
    ...navigation
      .filter((item) => item.path !== "/advanced" || developerModeEnabled)
      .map((item) => ({
        id: `page:${item.path}`,
        label: item.label,
        description: pageDescriptions[item.path],
        category: "pages" as const,
        icon: item.icon,
        active: activePath === item.path,
        keywords: [item.path.slice(1), "go to", "open", "navigate"],
        run: () => onNavigate(item.path),
      })),
    ...runtimeTargets.map((target) => ({
      id: `runtime:${target.target_id}`,
      label: target.name,
      description:
        target.state === "ready"
          ? `${target.kind === "wsl" ? "WSL" : "Native"} runtime · Ready to activate`
          : `${target.state} · Open Runtime to inspect or recover`,
      category: "runtimes" as const,
      icon: Server,
      active: target.target_id === selectedRuntimeTargetId,
      keywords: [
        target.kind,
        target.distribution ?? "",
        target.platform,
        target.state,
        "switch",
        "runtime",
      ],
      run: () => {
        if (target.state === "ready") onSelectRuntimeTarget(target.target_id)
        else onNavigate("/runtime")
      },
    })),
    {
      id: "action:run-setup-wizard",
      label: "Run Setup Wizard",
      description: "Review Desktop setup without resetting onboarding.",
      category: "actions",
      icon: SlidersHorizontal,
      keywords: ["setup", "wizard", "onboarding", "configuration", "reopen"],
      run: () => onNavigate("/runtime/setup" as DesktopRoutePath),
    },
    {
      id: "action:refresh-runtime",
      label: "Refresh runtime",
      description:
        "Discover available runtimes and refresh their connection status.",
      category: "actions",
      icon: RefreshCw,
      keywords: ["reconnect", "discover", "reload", "targets", "connection"],
      run: onRefreshRuntime,
    },
    {
      id: "action:sidebar",
      label: sidebarOpen ? "Hide sidebar" : "Show sidebar",
      description:
        "Toggle the Desktop navigation sidebar without leaving this page.",
      category: "actions",
      icon: Menu,
      keywords: ["toggle", "navigation", "panel", "collapse", "expand"],
      run: onToggleSidebar,
    },
    {
      id: "action:canvas",
      label:
        preferences.mode === "canvas" ? "Use standard mode" : "Use canvas mode",
      description:
        "Switch between the standard Desktop surface and Canvas presentation.",
      category: "actions",
      icon: Sparkles,
      keywords: ["appearance", "display", "background", "presentation"],
      run: () =>
        updatePresentation({
          mode: preferences.mode === "canvas" ? "standard" : "canvas",
        }),
    },
    {
      id: "action:titlebar",
      label:
        preferences.headerLayout === "titlebar"
          ? "Show page headers"
          : "Move page headers to titlebar",
      description:
        "Switch between compact titlebar actions and full page headers.",
      category: "actions",
      icon: LayoutPanelTop,
      keywords: ["header", "toolbar", "compact", "titlebar", "layout"],
      run: () =>
        updatePresentation({
          headerLayout:
            preferences.headerLayout === "titlebar" ? "header" : "titlebar",
        }),
    },
    ...(["light", "dark", "system"] as const).map((value) => ({
      id: `preference:theme-${value}`,
      label: `${value[0].toUpperCase()}${value.slice(1)} theme`,
      description:
        value === "system"
          ? "Follow the operating system's color theme."
          : `Use the ${value} Desktop color theme.`,
      category: "preferences" as const,
      icon: value === "light" ? Sun : value === "dark" ? Moon : Laptop,
      keywords: ["appearance", "color", "display", "theme"],
      active: theme === value,
      run: () => setTheme(value),
    })),
    ...(["appearance", "desktop", "setup"] as const).map((section) => ({
      id: `preference:settings-${section}`,
      label:
        section === "appearance"
          ? "Appearance settings"
          : section === "desktop"
            ? "Desktop settings"
            : "Runtime setup settings",
      description:
        section === "appearance"
          ? "Customize presentation, surface, effects and themes."
          : section === "desktop"
            ? "Configure launcher, notifications and Desktop behavior."
            : "Inspect runtime configuration and onboarding.",
      category: "preferences" as const,
      icon:
        section === "appearance"
          ? Palette
          : section === "desktop"
            ? Settings2
            : SlidersHorizontal,
      keywords: ["configure", "preferences", "options", section],
      run: () =>
        section === "setup" ? onNavigate("/runtime") : onOpenSettings(section),
    })),
  ]
}
