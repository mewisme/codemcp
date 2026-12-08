import {
  Activity,
  Bot,
  BrainCircuit,
  Cable,
  Cloud,
  FileText,
  FolderKanban,
  House,
  Layers3,
  Network,
  PlugZap,
  ServerCog,
  Settings2,
  ShieldCheck,
  Sparkles,
} from "lucide-react"

import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import type { DesktopRoutePath } from "./layout-state"

export type NavigationItem = {
  path: DesktopRoutePath
  label: string
  icon: typeof House
}

export const primaryNavigation: NavigationItem[] = [
  { path: "/home", label: "Home", icon: House },
  { path: "/openai", label: "OpenAI Workspace", icon: Sparkles },
  {
    path: "/workspaces",
    label: "Workspaces",
    icon: FolderKanban,
  },
  { path: "/agents", label: "Agents", icon: Bot },
]

export const secondaryNavigation: NavigationItem[] = [
  { path: "/connections", label: "Connections", icon: Cable },
  { path: "/activity", label: "Activity", icon: Activity },
  { path: "/prompts", label: "Prompts", icon: FileText },
  { path: "/llm", label: "LLM Providers", icon: BrainCircuit },
  { path: "/upstream", label: "MCP Servers", icon: Network },
  { path: "/integrations", label: "Integrations", icon: PlugZap },
  { path: "/openai-admin", label: "OpenAI Services", icon: Cloud },
  { path: "/approvals", label: "Approvals", icon: ShieldCheck },
  { path: "/runtime", label: "Runtime", icon: ServerCog },
  { path: "/advanced", label: "Advanced", icon: Layers3 },
  { path: "/settings", label: "Settings", icon: Settings2 },
]

export const navigation = [...primaryNavigation, ...secondaryNavigation]

export const pageDescriptions: Record<DesktopRoutePath, string> = {
  "/home": "Your local CodeMCP environment, in one place",
  "/openai": "Persistent ChatGPT sessions and managed-agent surfaces",
  "/workspaces": "Manage project roots, access, containers and context",
  "/agents": "Canonical managed agents, execution and follow-up actions",
  "/connections": "Live availability of runtime-facing services",
  "/activity": "Canonical journal history and runtime-streamed events",
  "/prompts": "Go-managed global and workspace Prompt definitions",
  "/llm": "Conventional LLM providers, models and managed credentials",
  "/upstream": "Go-managed upstream MCP servers, tools and OAuth authorization",
  "/integrations": "RTK, CodeGraph, TypeSafe and Go integration diagnostics",
  "/openai-admin":
    "Browser and ChatGPT Web integration, OpenAI tunnel and managed resources",
  "/approvals": "Permission requests and grants reviewed through Go",
  "/runtime": "Go runtime health, configuration, security and maintenance",
  "/advanced": "Canonical Go capability inventory and diagnostics",
  "/settings":
    "Desktop appearance, launcher and local notification preferences",
}

export function activeDesktopNavigationPath(pathname: string) {
  if (pathname === "/diagnostics" || pathname.startsWith("/diagnostics/"))
    return "/advanced"
  for (const base of [
    "/workspaces",
    "/agents",
    "/activity",
    "/prompts",
    "/runtime",
    "/settings",
  ]) {
    if (pathname.startsWith(base + "/")) return base
  }
  return pathname
}

export function phaseLabel(phase: DesktopShellPhase) {
  return phase[0].toUpperCase() + phase.slice(1)
}

/** Data-dense and master-detail pages own their panes and fill the viewport. */
const paneOwnedPaths: readonly string[] = [
  "/activity",
  "/workspaces",
  "/agents",
  "/approvals",
  "/runtime",
  "/advanced",
]

export function isPaneOwnedPath(path: string) {
  return paneOwnedPaths.includes(path)
}

/** Readable measure for form-like and list pages on ultrawide displays. */
export const PAGE_CONTENT_MAX_WIDTH_CLASS = "max-w-[96rem]"

/**
 * Single content-width decision for the shell page container. Pane-owned pages
 * and the native OpenAI surface fill the width; others are capped and centered
 * unless the caller opts out with `fullWidth`.
 */
export function pageContentWidthClass(path: string, fullWidth = false) {
  return fullWidth || path === "/openai" || isPaneOwnedPath(path)
    ? ""
    : PAGE_CONTENT_MAX_WIDTH_CLASS
}
