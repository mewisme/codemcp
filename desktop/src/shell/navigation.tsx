import { ChevronRight, Workflow } from "lucide-react"

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { DesktopAppIcon } from "./app-icon"
import type { DesktopRoutePath } from "./layout-state"
import {
  type NavigationItem,
  phaseLabel,
  primaryNavigation,
  secondaryNavigation,
} from "./navigation-model"

export function DesktopSidebar({
  activePath,
  phase,
  activeTargetName,
  canvasMode,
  developerModeEnabled = false,
  onNavigate,
}: {
  activePath: string
  phase: DesktopShellPhase
  activeTargetName?: string
  canvasMode: boolean
  developerModeEnabled?: boolean
  onNavigate: (path: DesktopRoutePath) => void
}) {
  return (
    <Sidebar
      collapsible="icon"
      className={cn(
        "border-r border-sidebar-border",
        canvasMode &&
          "[&>[data-slot=sidebar-inner]]:bg-sidebar/75 [&>[data-slot=sidebar-inner]]:backdrop-blur-lg"
      )}
      aria-label="CodeMCP Desktop navigation"
    >
      <SidebarHeader className="h-14 shrink-0 flex-row items-center border-b border-sidebar-border px-3 py-0 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              tooltip="CodeMCP Desktop"
              aria-label="CodeMCP Desktop"
              onClick={() => onNavigate("/home")}
              className="h-10 rounded-lg px-1 group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!"
            >
              <DesktopAppIcon className="size-9 shrink-0 rounded-xl border border-sidebar-border bg-sidebar-accent object-contain p-1 group-data-[collapsible=icon]:size-8" />
              <span className="grid min-w-0 flex-1 gap-0.5 text-left leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate text-sm font-semibold tracking-tight">
                  CodeMCP
                </span>
                <span className="truncate text-[11px] text-sidebar-foreground/60">
                  DESKTOP WORKSPACE
                </span>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent className="gap-3 px-2 pt-3">
        <NavigationGroup
          label="WORKSPACE"
          items={primaryNavigation}
          activePath={activePath}
          onNavigate={onNavigate}
        />
        <NavigationGroup
          label="OPERATIONS"
          items={secondaryNavigation.filter(
            (item) => item.path !== "/advanced" || developerModeEnabled
          )}
          activePath={activePath}
          onNavigate={onNavigate}
        />
      </SidebarContent>

      <SidebarFooter className="border-t border-sidebar-border p-3 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:p-2">
        <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-sidebar-border bg-sidebar-accent/30 p-3 group-data-[collapsible=icon]:hidden">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold tracking-widest text-sidebar-foreground/60 uppercase">
              ACTIVE ENVIRONMENT
            </span>
            <ConnectionDot phase={phase} />
          </div>
          <span
            className="truncate text-xs font-medium"
            title={activeTargetName ?? undefined}
          >
            {activeTargetName ?? "No runtime attached"}
          </span>
          <span className="text-[11px] text-sidebar-foreground/60">
            {phaseLabel(phase)}
          </span>
        </div>
        <SidebarMenu className="group-data-[collapsible=icon]:flex">
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              tooltip="Runtime status"
              aria-label="Runtime status"
              onClick={() => onNavigate("/runtime")}
              className="group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!"
            >
              <Workflow />
              <span className="group-data-[collapsible=icon]:hidden">
                Runtime status
              </span>
              <ChevronRight className="ml-auto group-data-[collapsible=icon]:hidden" />
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

function NavigationGroup({
  label,
  items,
  activePath,
  onNavigate,
}: {
  label: string
  items: NavigationItem[]
  activePath: string
  onNavigate: (path: DesktopRoutePath) => void
}) {
  return (
    <SidebarGroup className="gap-1 p-0">
      <SidebarGroupLabel className="px-3 text-[10px] font-semibold tracking-[0.14em] text-sidebar-foreground/55">
        {label}
      </SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu className="gap-0.5">
          {items.map((item) => (
            <SidebarMenuItem key={item.path}>
              <SidebarMenuButton
                isActive={activePath === item.path}
                size="sm"
                tooltip={item.label}
                aria-label={item.label}
                aria-current={activePath === item.path ? "page" : undefined}
                onClick={() => onNavigate(item.path)}
                className="h-9 rounded-md px-3 data-[active=true]:font-semibold"
              >
                <item.icon />
                <span className="flex-1 truncate">{item.label}</span>
                {activePath === item.path ? (
                  <span className="size-1.5 rounded-full bg-sidebar-primary group-data-[collapsible=icon]:hidden" />
                ) : null}
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}

function ConnectionDot({ phase }: { phase: DesktopShellPhase }) {
  return (
    <span
      className={cn("size-2 shrink-0 rounded-full", phaseDotColor(phase))}
      aria-label={phaseLabel(phase)}
      title={phaseLabel(phase)}
    />
  )
}

function phaseDotColor(phase: DesktopShellPhase) {
  if (phase === "connected") return "bg-emerald-500"
  if (phase === "degraded") return "bg-amber-500"
  if (phase === "disconnected") return "bg-destructive"
  return "bg-muted-foreground"
}
