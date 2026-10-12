import {
  Activity,
  Bot,
  Cable,
  FolderKanban,
  House,
  Layers3,
  ServerCog,
  Settings2,
  ShieldCheck,
  Sparkles,
} from "lucide-react"
import type { DesktopRoutePath } from "../layout-state"
import type { DesktopShellPhase } from "../runtime-shell"

export type NavigationItem = {
  path: DesktopRoutePath
  label: string
  icon: typeof House
  shortcut?: string
}

export const primaryNavigation: NavigationItem[] = [
  { path: "/home", label: "Home", icon: House, shortcut: "H" },
  { path: "/openai", label: "OpenAI Workspace", icon: Sparkles, shortcut: "O" },
  {
    path: "/workspaces",
    label: "Workspaces",
    icon: FolderKanban,
    shortcut: "W",
  },
  { path: "/agents", label: "Agents", icon: Bot, shortcut: "A" },
]

export const secondaryNavigation: NavigationItem[] = [
  { path: "/connections", label: "Connections", icon: Cable, shortcut: "C" },
  { path: "/activity", label: "Activity", icon: Activity, shortcut: "Y" },
  { path: "/approvals", label: "Approvals", icon: ShieldCheck, shortcut: "P" },
  { path: "/runtime", label: "Runtime", icon: ServerCog, shortcut: "R" },
  { path: "/advanced", label: "Advanced", icon: Layers3, shortcut: "V" },
  { path: "/settings", label: "Settings", icon: Settings2, shortcut: "S" },
]

export const navigation = [...primaryNavigation, ...secondaryNavigation]

export const pageDescriptions: Record<DesktopRoutePath, string> = {
  "/home": "Your local CodeMCP environment, in one place",
  "/openai": "Persistent ChatGPT sessions and managed-agent surfaces",
  "/workspaces": "Manage project roots, access, containers and context",
  "/agents": "Canonical managed agents, execution and follow-up actions",
  "/connections": "Live availability of runtime-facing services",
  "/activity": "Canonical journal history and runtime-streamed events",
  "/approvals": "Permission requests and grants reviewed through Go",
  "/runtime": "Local runtime health and lifecycle",
  "/advanced": "Canonical Go capability inventory and diagnostics",
  "/settings": "Desktop preferences and runtime setup",
}

export function activeDesktopNavigationPath(pathname: string) {
  if (pathname.startsWith("/workspaces/")) return "/workspaces"
  if (pathname.startsWith("/activity/events/")) return "/activity"
  return pathname
}

export function phaseLabel(phase: DesktopShellPhase) {
  return phase[0].toUpperCase() + phase.slice(1)
}
