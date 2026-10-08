import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react"
import {
  Activity,
  Bot,
  Cable,
  ChevronRight,
  FolderKanban,
  House,
  Laptop,
  Moon,
  Palette,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  ShieldCheck,
  ServerCog,
  Layers3,
  Sun,
  Workflow,
} from "lucide-react"
import {
  HashRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom"

import { useTheme } from "@/components/layout/theme-provider"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command"
import { Kbd } from "@/components/ui/kbd"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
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
  SidebarRail,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { RuntimeClient } from "@/lib/runtime-client"
import { useRuntimeClient } from "@/lib/runtime-client-context"

import {
  DesktopConnectionsPage,
  DesktopHomePage,
  DesktopWorkspacesPage,
} from "./home"
import { DesktopRuntimeClient } from "./runtime-client"
import { DesktopLauncherSettings } from "./lifecycle/settings"
import { desktopRecovery } from "./recovery"
import { DesktopAppIcon } from "./app-icon"
import { useDesktopNativeNavigation } from "./lifecycle/navigation"
import {
  isDesktopRoute,
  type DesktopRoutePath,
  useDesktopLayoutState,
} from "./layout-state"
import { DesktopCanvasHero } from "./presentation/canvas-hero"
import {
  DesktopPresentationControls,
  DesktopPresentationSettings,
} from "./presentation/controls"
import {
  DesktopPresentationProvider,
  useDesktopPresentation,
} from "./presentation/state"
import { useDesktopRuntimeShell, type DesktopShellPhase } from "./runtime-shell"
import type { DesktopSetupClient } from "./setup/client"

// Operator screens are substantial and are not required to paint Home. Keep
// their own async bundles so startup only loads the active Desktop area.
const DesktopActivityPage = lazy(() =>
  import("./operator/activity").then((module) => ({
    default: module.DesktopActivityPage,
  }))
)
const DesktopAgentsPage = lazy(() =>
  import("./operator/agents").then((module) => ({
    default: module.DesktopAgentsPage,
  }))
)
const DesktopApprovalsPage = lazy(() =>
  import("./operator/approvals").then((module) => ({
    default: module.DesktopApprovalsPage,
  }))
)
const DesktopRuntimeOperatorPage = lazy(() =>
  import("./operator/runtime").then((module) => ({
    default: module.DesktopRuntimeOperatorPage,
  }))
)
const DesktopOperationBrowser = lazy(() =>
  import("./operator/catalog").then((module) => ({
    default: module.DesktopOperationBrowser,
  }))
)
const DesktopOpenAIWorkspace = lazy(() =>
  import("./openai-workspace").then((module) => ({
    default: module.DesktopOpenAIWorkspace,
  }))
)
const DesktopSetupDashboard = lazy(() =>
  import("./setup/dashboard").then((module) => ({
    default: module.DesktopSetupDashboard,
  }))
)

const sidebarStyle = {
  "--sidebar-width": "15.5rem",
  "--sidebar-width-icon": "3.25rem",
} as CSSProperties

type NavigationItem = {
  path: DesktopRoutePath
  label: string
  icon: typeof House
  shortcut?: string
}

const primaryNavigation: NavigationItem[] = [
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

const secondaryNavigation: NavigationItem[] = [
  { path: "/connections", label: "Connections", icon: Cable, shortcut: "C" },
  { path: "/activity", label: "Activity", icon: Activity, shortcut: "Y" },
  { path: "/approvals", label: "Approvals", icon: ShieldCheck, shortcut: "P" },
  { path: "/runtime", label: "Runtime", icon: ServerCog, shortcut: "R" },
  { path: "/advanced", label: "Advanced", icon: Layers3, shortcut: "V" },
  { path: "/settings", label: "Settings", icon: Settings2, shortcut: "S" },
]

const navigation = [...primaryNavigation, ...secondaryNavigation]

const pageDescriptions: Record<DesktopRoutePath, string> = {
  "/home": "An overview of your local operations",
  "/openai": "Native ChatGPT and managed execution surfaces",
  "/workspaces": "Registered environments and project availability",
  "/agents": "Managed executions and follow-up actions",
  "/connections": "Service endpoints and connection health",
  "/activity": "Live signals, journal history and events",
  "/approvals": "Review requests and active grants",
  "/runtime": "Local runtime health and lifecycle",
  "/advanced": "Canonical operations and diagnostics",
  "/settings": "Desktop preferences and runtime setup",
}

export function DesktopControlCenter({
  setupClient,
}: {
  setupClient: DesktopSetupClient
}) {
  const runtimeClient = useRuntimeClient()
  return (
    <DesktopPresentationProvider>
      <HashRouter>
        <DesktopControlCenterShell
          setupClient={setupClient}
          runtimeClient={runtimeClient}
        />
      </HashRouter>
    </DesktopPresentationProvider>
  )
}

function DesktopControlCenterShell({
  setupClient,
  runtimeClient,
}: {
  setupClient: DesktopSetupClient
  runtimeClient: RuntimeClient
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const { state: layout, update: updateLayout } = useDesktopLayoutState()
  const [commandOpen, setCommandOpen] = useState(false)
  const [presentationOpen, setPresentationOpen] = useState(false)
  const { preferences } = useDesktopPresentation()

  const runtime = useDesktopRuntimeShell(setupClient)
  const operatorTarget = runtime.activeTarget?.target_id ?? ""
  const { selectTarget, targets, snapshot } = runtime
  const activeTargetId = snapshot?.active_target_id
  const operatorConnection = runtime.snapshot?.connection ?? {
    phase: "disconnected" as const,
    control_connected: false,
    stream_connected: false,
    reconnect_attempt: 0,
    runtime_replacements: 0,
  }
  const operatorKey = [
    operatorTarget,
    operatorConnection.run_id,
    runtime.snapshot?.switch_generation,
  ].join(":")
  const boundRuntimeClient = useMemo(
    () =>
      runtimeClient instanceof DesktopRuntimeClient
        ? runtimeClient.withBinding({
            targetId: operatorTarget,
            generation: runtime.snapshot?.switch_generation,
            runId: operatorConnection.run_id ?? undefined,
          })
        : runtimeClient,
    [
      runtimeClient,
      operatorTarget,
      runtime.snapshot?.switch_generation,
      operatorConnection.run_id,
    ]
  )

  useEffect(() => {
    if (
      isDesktopRoute(location.pathname) &&
      location.pathname !== layout.route
    ) {
      updateLayout({ route: location.pathname })
    }
  }, [layout.route, location.pathname, updateLayout])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        setCommandOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [])

  const current = useMemo(
    () =>
      navigation.find((item) => item.path === location.pathname) ??
      primaryNavigation[0],
    [location.pathname]
  )

  const go = useCallback(
    (path: DesktopRoutePath) => {
      setCommandOpen(false)
      navigate(path)
    },
    [navigate]
  )

  useDesktopNativeNavigation({
    ready: Boolean(snapshot),
    activeTargetId,
    targets,
    selectTarget,
    navigate,
  })

  const deepLinkParams = new URLSearchParams(location.search)
  const deepLinkWorkspace = deepLinkParams.get("workspace_id") ?? undefined
  const deepLinkResource = deepLinkParams.get("resource_id") ?? undefined

  return (
    <TooltipProvider>
      <SidebarProvider
        open={layout.sidebarOpen}
        onOpenChange={(sidebarOpen) => updateLayout({ sidebarOpen })}
        style={sidebarStyle}
        className="h-svh min-h-0 overflow-hidden bg-background"
      >
        <Sidebar
          collapsible="icon"
          className="border-r border-sidebar-border"
          aria-label="CodeMCP Desktop navigation"
        >
          <SidebarHeader className="border-b border-sidebar-border px-3 pt-5 pb-4">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  size="lg"
                  tooltip="CodeMCP Desktop"
                  onClick={() => go("/home")}
                  className="h-12 rounded-lg px-1"
                >
                  <DesktopAppIcon className="size-10 shrink-0 rounded-xl border border-sidebar-border bg-sidebar-accent object-contain p-1" />
                  <span className="grid min-w-0 flex-1 gap-0.5 text-left leading-tight">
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
              activePath={location.pathname}
              onNavigate={go}
            />
            <NavigationGroup
              label="OPERATIONS"
              items={secondaryNavigation}
              activePath={location.pathname}
              onNavigate={go}
            />
          </SidebarContent>

          <SidebarFooter className="border-t border-sidebar-border p-3">
            <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-sidebar-border bg-sidebar-accent/30 p-3 group-data-[collapsible=icon]:hidden">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold tracking-widest text-sidebar-foreground/60 uppercase">
                  ACTIVE ENVIRONMENT
                </span>
                <ConnectionDot phase={runtime.phase} />
              </div>
              <span
                className="truncate text-xs font-medium"
                title={runtime.activeTarget?.name ?? undefined}
              >
                {runtime.activeTarget?.name ?? "No runtime attached"}
              </span>
              <span className="text-[11px] text-sidebar-foreground/60">
                {phaseLabel(runtime.phase)}
              </span>
            </div>
            <SidebarMenu className="group-data-[collapsible=icon]:flex">
              <SidebarMenuItem>
                <SidebarMenuButton
                  size="sm"
                  tooltip="Runtime status"
                  onClick={() => go("/runtime")}
                  className="group-data-[collapsible=icon]:justify-center"
                >
                  <Workflow />
                  <span>Runtime status</span>
                  <ChevronRight className="ml-auto group-data-[collapsible=icon]:hidden" />
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>

        <SidebarInset className="min-h-0 w-0 min-w-0 flex-1 overflow-hidden">
          <DesktopHeader
            current={current}
            phase={runtime.phase}
            targets={runtime.targets}
            selectedTargetId={runtime.selectedTargetId}
            onSelectTarget={(targetId) => void runtime.selectTarget(targetId)}
            onRefresh={() => void runtime.refresh()}
            onOpenCommand={() => setCommandOpen(true)}
            presentationOpen={presentationOpen}
            onPresentationOpenChange={setPresentationOpen}
          />

          <ScrollArea className="min-h-0 flex-1 bg-muted/25">
            <div
              className={
                location.pathname === "/openai"
                  ? "mx-auto w-full p-3 sm:p-4"
                  : "mx-auto w-full max-w-[92rem] p-4 sm:p-6 xl:px-8"
              }
            >
              <ShellStateNotice
                phase={runtime.phase}
                error={runtime.error}
                target={
                  runtime.targets.find(
                    (item) => item.target_id === runtime.selectedTargetId
                  ) ?? null
                }
                connection={operatorConnection}
                onRefresh={() => void runtime.refresh()}
                onNavigate={go}
              />
              {location.pathname !== "/openai" ? (
                <DesktopCanvasHero
                  title={current.label}
                  subtitle={pageDescriptions[current.path]}
                  target={runtime.activeTarget?.name}
                  compact={current.path !== "/home"}
                />
              ) : null}
              <Suspense
                key={location.pathname}
                fallback={
                  <div
                    role="status"
                    aria-label="Loading Desktop area"
                    className="flex flex-col gap-3"
                  >
                    <Skeleton className="h-10 w-2/5" />
                    <Skeleton className="h-36 w-full" />
                    <Skeleton className="h-44 w-full" />
                  </div>
                }
              >
                <Routes>
                  <Route
                    path="/"
                    element={<Navigate replace to={layout.route} />}
                  />
                  <Route
                    path="/home"
                    element={
                      <DesktopHomePage
                        key={operatorKey}
                        runtimeClient={boundRuntimeClient}
                        phase={runtime.phase}
                        activeTarget={runtime.activeTarget}
                        panelLayout={layout.homePanels}
                        onPanelLayoutChange={(homePanels) =>
                          updateLayout({ homePanels })
                        }
                      />
                    }
                  />
                  <Route
                    path="/openai"
                    element={
                      <DesktopOpenAIWorkspace
                        phase={runtime.phase}
                        targetId={runtime.activeTarget?.target_id ?? ""}
                        panels={layout.openaiPanels}
                        collapsed={layout.openaiCollapsed}
                        obscured={commandOpen || presentationOpen}
                        onPanelsChange={(openaiPanels) =>
                          updateLayout({ openaiPanels })
                        }
                        onCollapsedChange={(openaiCollapsed) =>
                          updateLayout({ openaiCollapsed })
                        }
                      />
                    }
                  />
                  <Route
                    path="/workspaces"
                    element={
                      <DesktopWorkspacesPage
                        key={operatorKey}
                        runtimeClient={boundRuntimeClient}
                        phase={runtime.phase}
                      />
                    }
                  />
                  <Route
                    path="/agents"
                    element={
                      <DesktopAgentsPage
                        key={operatorKey}
                        targetId={operatorTarget}
                        workspaceId={deepLinkWorkspace}
                        focusId={deepLinkResource}
                        generation={runtime.snapshot?.switch_generation}
                        runId={operatorConnection.run_id ?? undefined}
                        connected={runtime.phase === "connected"}
                      />
                    }
                  />
                  <Route
                    path="/connections"
                    element={
                      <DesktopConnectionsPage
                        key={operatorKey}
                        runtimeClient={boundRuntimeClient}
                        phase={runtime.phase}
                      />
                    }
                  />
                  <Route
                    path="/activity"
                    element={
                      <DesktopActivityPage
                        key={operatorKey}
                        targetId={operatorTarget}
                        workspaceId={deepLinkWorkspace}
                        switchGeneration={runtime.snapshot?.switch_generation}
                        connection={operatorConnection}
                      />
                    }
                  />
                  <Route
                    path="/approvals"
                    element={
                      <DesktopApprovalsPage
                        key={operatorKey}
                        targetId={operatorTarget}
                        workspaceId={deepLinkWorkspace}
                        focusId={deepLinkResource}
                        connected={runtime.phase === "connected"}
                        generation={runtime.snapshot?.switch_generation}
                        runId={operatorConnection.run_id ?? undefined}
                        switchGeneration={
                          runtime.snapshot?.switch_generation ?? 0
                        }
                      />
                    }
                  />
                  <Route
                    path="/runtime"
                    element={
                      <DesktopRuntimeOperatorPage
                        target={runtime.activeTarget}
                        phase={runtime.phase}
                        onRefresh={runtime.refresh}
                        generation={runtime.snapshot?.switch_generation}
                        runId={operatorConnection.run_id ?? undefined}
                      />
                    }
                  />
                  <Route
                    path="/advanced"
                    element={
                      <DesktopOperationBrowser
                        key={operatorKey}
                        targetId={operatorTarget}
                        generation={runtime.snapshot?.switch_generation}
                        runId={operatorConnection.run_id ?? undefined}
                        connected={runtime.phase === "connected"}
                      />
                    }
                  />
                  <Route
                    path="/settings"
                    element={
                      <div className="flex flex-col gap-4">
                        <DesktopPresentationSettings />
                        <DesktopLauncherSettings />
                        <DesktopSetupDashboard client={setupClient} />
                      </div>
                    }
                  />
                  <Route path="*" element={<Navigate replace to="/home" />} />
                </Routes>
              </Suspense>
            </div>
          </ScrollArea>
        </SidebarInset>

        <DesktopCommandPalette
          open={commandOpen}
          currentPath={location.pathname}
          onOpenChange={setCommandOpen}
          onNavigate={go}
        />
        <span
          className="sr-only"
          data-desktop-presentation-mode={preferences.mode}
        >
          {preferences.mode === "canvas"
            ? "Canvas presentation enabled"
            : "Standard presentation enabled"}
        </span>
      </SidebarProvider>
    </TooltipProvider>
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

function DesktopHeader({
  current,
  phase,
  targets,
  selectedTargetId,
  onSelectTarget,
  onRefresh,
  onOpenCommand,
  presentationOpen,
  onPresentationOpenChange,
}: {
  current: NavigationItem
  phase: DesktopShellPhase
  targets: Array<{ target_id: string; name: string; distribution?: string }>
  selectedTargetId: string
  onSelectTarget: (targetId: string) => void
  onRefresh: () => void
  onOpenCommand: () => void
  presentationOpen: boolean
  onPresentationOpenChange: (open: boolean) => void
}) {
  const { preferences } = useDesktopPresentation()
  return (
    <header className="flex h-[4.25rem] shrink-0 items-center gap-3 border-b bg-background px-3 sm:px-5">
      <SidebarTrigger />
      <Separator orientation="vertical" className="h-7" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Breadcrumb className="hidden sm:block">
          <BreadcrumbList className="text-[11px]">
            <BreadcrumbItem>CodeMCP</BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>{current.label}</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        <div className="flex min-w-0 items-baseline gap-3">
          <span className="truncate text-sm font-semibold tracking-tight sm:text-base">
            {current.label}
          </span>
          <span className="hidden truncate text-xs text-muted-foreground 2xl:inline">
            {pageDescriptions[current.path]}
          </span>
        </div>
      </div>

      <div className="ml-auto flex min-w-0 items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="hidden 2xl:inline-flex"
          onClick={onOpenCommand}
        >
          <Search data-icon="inline-start" />
          Jump to
          <Kbd>Ctrl K</Kbd>
        </Button>

        <Badge
          variant={phase === "degraded" ? "destructive" : "outline"}
          className="hidden md:inline-flex"
        >
          {phaseLabel(phase)}
        </Badge>

        <Select
          value={selectedTargetId}
          disabled={
            !targets.length || phase === "discovering" || phase === "connecting"
          }
          onValueChange={onSelectTarget}
        >
          <SelectTrigger
            className="w-[8rem] sm:w-[12rem] xl:w-[14rem]"
            aria-label="Active runtime target"
          >
            <SelectValue placeholder="Runtime target" />
          </SelectTrigger>
          <SelectContent>
            {targets.map((target) => (
              <SelectItem key={target.target_id} value={target.target_id}>
                {target.distribution
                  ? target.name + " · " + target.distribution
                  : target.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh runtime targets"
          onClick={onRefresh}
        >
          <RefreshCw />
        </Button>

        <Popover
          open={presentationOpen}
          onOpenChange={onPresentationOpenChange}
        >
          <PopoverTrigger asChild>
            <Button
              size="icon-sm"
              variant={preferences.mode === "canvas" ? "secondary" : "outline"}
              aria-label="Customize Desktop appearance"
              aria-expanded={presentationOpen}
              title={
                preferences.mode === "canvas"
                  ? "Canvas mode active · customize appearance"
                  : "Switch to Canvas mode"
              }
            >
              <Palette />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="max-h-[min(80svh,36rem)] w-88 max-w-[calc(100vw-2rem)] overflow-y-auto"
          >
            <div className="mb-4 flex flex-col gap-1">
              <p className="text-sm font-semibold">Display & rendering</p>
              <p className="text-xs text-muted-foreground">
                Choose how the Desktop is presented.
              </p>
            </div>
            <DesktopPresentationControls compact />
          </PopoverContent>
        </Popover>

        <DesktopThemeToggle />
      </div>
    </header>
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
      className="hidden xl:flex"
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

function DesktopCommandPalette({
  open,
  currentPath,
  onOpenChange,
  onNavigate,
}: {
  open: boolean
  currentPath: string
  onOpenChange: (open: boolean) => void
  onNavigate: (path: DesktopRoutePath) => void
}) {
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Navigate CodeMCP Desktop"
      description="Open a Desktop control-center area."
    >
      <Command>
        <CommandInput placeholder="Search Desktop areas..." />
        <CommandList>
          <CommandEmpty>No matching area.</CommandEmpty>
          <CommandGroup heading="Navigate">
            {navigation.map((item) => (
              <CommandItem
                key={item.path}
                data-checked={currentPath === item.path}
                onSelect={() => onNavigate(item.path)}
              >
                <item.icon />
                <span>{item.label}</span>
                {item.shortcut ? (
                  <CommandShortcut>{item.shortcut}</CommandShortcut>
                ) : null}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  )
}

function ShellStateNotice({
  phase,
  error,
  target,
  connection,
  onRefresh,
  onNavigate,
}: {
  phase: DesktopShellPhase
  error: string
  target: import("./native").RuntimeTargetView | null
  connection: import("./native").DesktopConnectionSnapshot
  onRefresh: () => void
  onNavigate: (path: DesktopRoutePath) => void
}) {
  const recovery = desktopRecovery(phase, error, target, connection)
  if (!recovery) return null

  return (
    <Alert variant={recovery.severity} className="mb-4">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{recovery.message}</span>
        {recovery.action ? (
          <Button
            size="sm"
            variant="outline"
            onClick={
              recovery.action === "refresh"
                ? onRefresh
                : () =>
                    onNavigate(
                      recovery.action === "settings" ? "/settings" : "/runtime"
                    )
            }
          >
            {recovery.action === "refresh" ? <RefreshCw /> : <Settings2 />}
            {recovery.action === "settings"
              ? "Open setup"
              : recovery.action === "runtime"
                ? "Runtime details"
                : "Retry"}
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}

function ConnectionDot({ phase }: { phase: DesktopShellPhase }) {
  return (
    <span
      className="size-2 shrink-0 rounded-full bg-sidebar-primary"
      aria-label={phaseLabel(phase)}
      title={phaseLabel(phase)}
    />
  )
}

function phaseLabel(phase: DesktopShellPhase) {
  return phase[0].toUpperCase() + phase.slice(1)
}
