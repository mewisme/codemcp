import type { CSSProperties, ReactNode } from "react"
import {
  Activity,
  Bot,
  Boxes,
  Cable,
  FolderKanban,
  House,
  Laptop,
  Moon,
  Settings2,
  Sparkles,
  Sun,
  Workflow,
} from "lucide-react"

import { useTheme } from "@/components/theme-provider"
import { Badge } from "@/components/ui/badge"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

const primaryNavigation = [
  { label: "Home", icon: House },
  { label: "OpenAI", icon: Sparkles },
  { label: "Workspaces", icon: FolderKanban },
  { label: "Agents", icon: Bot },
]

const secondaryNavigation = [
  { label: "Connections", icon: Cable },
  { label: "Activity", icon: Activity },
  { label: "Settings", icon: Settings2 },
]

const sidebarStyle = {
  "--sidebar-width": "13rem",
  "--sidebar-width-icon": "3rem",
} as CSSProperties

function NavigationGroup({
  label,
  items,
}: {
  label: string
  items: Array<{
    label: string
    icon: typeof House
    active?: boolean
    onSelect?: () => void
  }>
}) {
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.label}>
              <SidebarMenuButton
                isActive={item.active}
                aria-current={item.active ? "page" : undefined}
                onClick={item.onSelect}
              >
                <item.icon />
                <span>{item.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}

function DesktopThemeToggle() {
  const { theme, setTheme } = useTheme()

  return (
    <ToggleGroup
      type="single"
      value={theme}
      onValueChange={(value) => {
        if (value === "light" || value === "dark" || value === "system") {
          setTheme(value)
        }
      }}
      variant="outline"
      size="sm"
      spacing={0}
      aria-label="Desktop theme"
    >
      <ToggleGroupItem value="light" aria-label="Light theme">
        <Sun />
      </ToggleGroupItem>
      <ToggleGroupItem value="dark" aria-label="Dark theme">
        <Moon />
      </ToggleGroupItem>
      <ToggleGroupItem value="system" aria-label="System theme">
        <Laptop />
      </ToggleGroupItem>
    </ToggleGroup>
  )
}

export function DesktopProbeShell({
  setupActive = false,
  setupContent,
  onOpenSetup,
  onOpenWorkspace,
}: {
  setupActive?: boolean
  setupContent?: ReactNode
  onOpenSetup?: () => void
  onOpenWorkspace?: () => void
}) {
  const workspaceItems = primaryNavigation.map((item) => ({
    ...item,
    active: item.label === "OpenAI" && !setupActive,
    onSelect: item.label === "OpenAI" ? onOpenWorkspace : undefined,
  }))
  const systemItems = secondaryNavigation.map((item) => ({
    ...item,
    active: item.label === "Settings" && setupActive,
    onSelect: item.label === "Settings" ? onOpenSetup : undefined,
  }))

  return (
    <SidebarProvider
      defaultOpen
      style={sidebarStyle}
      className="h-svh min-h-0 overflow-hidden bg-background"
    >
      <Sidebar
        collapsible="none"
        className="shrink-0 border-r border-sidebar-border"
        aria-label="CodeMCP Desktop navigation"
      >
        <SidebarHeader className="border-b border-sidebar-border p-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                size="lg"
                className="h-12 cursor-default hover:bg-transparent active:bg-transparent"
              >
                <span className="flex size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                  <Boxes className="size-4" />
                </span>
                <span className="grid min-w-0 flex-1 text-left leading-tight">
                  <span className="truncate font-semibold">CodeMCP</span>
                  <span className="truncate text-xs text-sidebar-foreground/60">
                    Desktop
                  </span>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent>
          <NavigationGroup label="Workspace" items={workspaceItems} />
          <NavigationGroup label="System" items={systemItems} />
        </SidebarContent>

        <SidebarFooter className="border-t border-sidebar-border p-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                className="cursor-default hover:bg-transparent active:bg-transparent"
                aria-label="Native host technology"
              >
                <Workflow />
                <span>Tauri native host</span>
                <Badge
                  variant="outline"
                  className="ml-auto h-5 border-sidebar-border bg-sidebar text-[10px] text-sidebar-foreground"
                >
                  v2
                </Badge>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>

      <SidebarInset className="min-h-0 w-0 min-w-0 flex-1 overflow-hidden">
        <header className="flex h-[68px] shrink-0 items-center gap-3 border-b bg-background px-4">
          <div className="flex min-w-0 items-center gap-3">
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem className="hidden sm:inline-flex">
                  <span>Desktop</span>
                </BreadcrumbItem>
                <BreadcrumbSeparator className="hidden sm:list-item" />
                <BreadcrumbItem>
                  <BreadcrumbPage>
                    {setupActive ? "Settings / Setup" : "OpenAI Workspace"}
                  </BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <Badge variant="secondary" className="hidden sm:inline-flex">
              Windows WebView2
            </Badge>
            <Separator orientation="vertical" className="h-4" />
            <DesktopThemeToggle />
          </div>
        </header>

        {setupActive ? (
          <ScrollArea
            className="min-h-0 flex-1 bg-muted/20"
            aria-label="Desktop setup settings"
          >
            <div className="p-4 sm:p-6">{setupContent}</div>
          </ScrollArea>
        ) : (
          <section
            className="native-surface-stage relative min-h-0 flex-1 bg-muted/20"
            aria-label="Native WebView surface region"
          >
            <div
              className="pointer-events-none absolute inset-3 grid gap-3"
              aria-hidden="true"
            >
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(17.5rem,34%)] gap-3">
                <div className="rounded-lg border border-dashed bg-background/50" />
                <div className="grid grid-rows-2 gap-3">
                  <div className="rounded-lg border border-dashed bg-background/50" />
                  <div className="rounded-lg border border-dashed bg-background/50" />
                </div>
              </div>
            </div>
          </section>
        )}
      </SidebarInset>
    </SidebarProvider>
  )
}
