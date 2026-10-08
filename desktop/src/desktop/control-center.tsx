import {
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
  FolderKanban,
  House,
  Laptop,
  Moon,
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
import { listen } from "@tauri-apps/api/event"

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
import { ScrollArea } from "@/components/ui/scroll-area"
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
import { DesktopActivityPage } from "./operator/activity"
import { DesktopAgentsPage } from "./operator/agents"
import { DesktopApprovalsPage } from "./operator/approvals"
import { DesktopRuntimeOperatorPage } from "./operator/runtime"
import { DesktopOperationBrowser } from "./operator/catalog"
import { DesktopRuntimeClient } from "./runtime-client"
import { DesktopLauncherSettings } from "./lifecycle/settings"
import { desktopRecovery } from "./recovery"
import { DesktopAppIcon } from "./app-icon"
import { takeDesktopNavigation, type DesktopNavigationIntent } from "./native"
import {
  isDesktopRoute,
  type DesktopRoutePath,
  useDesktopLayoutState,
} from "./layout-state"
import { DesktopOpenAIWorkspace } from "./openai-workspace"
import { useDesktopRuntimeShell, type DesktopShellPhase } from "./runtime-shell"
import type { DesktopSetupClient } from "./setup/client"
import { DesktopSetupDashboard } from "./setup/dashboard"

const sidebarStyle = {
  "--sidebar-width": "14rem",
  "--sidebar-width-icon": "3rem",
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

export function DesktopControlCenter({
  setupClient,
}: {
  setupClient: DesktopSetupClient
}) {
  const runtimeClient = useRuntimeClient()
  return (
    <HashRouter>
      <DesktopControlCenterShell
        setupClient={setupClient}
        runtimeClient={runtimeClient}
      />
    </HashRouter>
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

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    const navigateIntent = async (intent: DesktopNavigationIntent) => {
      if (disposed || !isDesktopRoute(intent.route)) return
      if (intent.target_id && intent.target_id !== activeTargetId) {
        // Native Rust revalidates target identity before the switch. Do not
        // navigate to a resource in a different runtime after a failed switch.
        if (!targets.some((target) => target.target_id === intent.target_id))
          return
        if (!(await selectTarget(intent.target_id))) return
      }
      if (disposed) return
      const params = new URLSearchParams()
      if (intent.workspace_id) params.set("workspace_id", intent.workspace_id)
      if (intent.resource_id) params.set("resource_id", intent.resource_id)
      navigate(intent.route + (params.size ? `?${params}` : ""))
    }
    void listen<DesktopNavigationIntent>("desktop:navigate", (event) => {
      void navigateIntent(event.payload)
    })
      .then((close) => {
        if (disposed) close()
        else unlisten = close
      })
      .catch(() => {})
    void takeDesktopNavigation()
      .then((intent) => {
        if (intent) void navigateIntent(intent)
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [navigate, selectTarget, activeTargetId, targets])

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
          <SidebarHeader className="border-b border-sidebar-border p-2">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  size="lg"
                  tooltip="CodeMCP Desktop"
                  onClick={() => go("/home")}
                >
                  <DesktopAppIcon className="size-8 rounded-md object-contain" />
                  <span className="grid min-w-0 flex-1 text-left leading-tight">
                    <span className="truncate font-semibold">CodeMCP</span>
                    <span className="truncate text-xs text-sidebar-foreground/60">
                      Desktop control center
                    </span>
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarHeader>

          <SidebarContent>
            <NavigationGroup
              label="Workspace"
              items={primaryNavigation}
              activePath={location.pathname}
              onNavigate={go}
            />
            <NavigationGroup
              label="System"
              items={secondaryNavigation}
              activePath={location.pathname}
              onNavigate={go}
            />
          </SidebarContent>

          <SidebarFooter className="border-t border-sidebar-border p-2">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  tooltip={
                    runtime.activeTarget?.name ?? "No active runtime target"
                  }
                  className="cursor-default"
                >
                  <Workflow />
                  <span className="min-w-0 flex-1 truncate">
                    {runtime.activeTarget?.name ?? "No active target"}
                  </span>
                  <ConnectionDot phase={runtime.phase} />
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
          />

          <ScrollArea className="min-h-0 flex-1 bg-muted/20">
            <div className="mx-auto w-full max-w-[96rem] p-4 sm:p-6">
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
                      obscured={commandOpen}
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
                      <DesktopLauncherSettings />
                      <DesktopSetupDashboard client={setupClient} />
                    </div>
                  }
                />
                <Route path="*" element={<Navigate replace to="/home" />} />
              </Routes>
            </div>
          </ScrollArea>
        </SidebarInset>

        <DesktopCommandPalette
          open={commandOpen}
          currentPath={location.pathname}
          onOpenChange={setCommandOpen}
          onNavigate={go}
        />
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
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.path}>
              <SidebarMenuButton
                isActive={activePath === item.path}
                tooltip={item.label}
                aria-current={activePath === item.path ? "page" : undefined}
                onClick={() => onNavigate(item.path)}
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

function DesktopHeader({
  current,
  phase,
  targets,
  selectedTargetId,
  onSelectTarget,
  onRefresh,
  onOpenCommand,
}: {
  current: NavigationItem
  phase: DesktopShellPhase
  targets: Array<{ target_id: string; name: string; distribution?: string }>
  selectedTargetId: string
  onSelectTarget: (targetId: string) => void
  onRefresh: () => void
  onOpenCommand: () => void
}) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-background px-3 sm:gap-3 sm:px-4">
      <SidebarTrigger />
      <Separator orientation="vertical" className="h-5" />
      <Breadcrumb className="min-w-0">
        <BreadcrumbList>
          <BreadcrumbItem className="hidden sm:inline-flex">
            <span>Desktop</span>
          </BreadcrumbItem>
          <BreadcrumbSeparator className="hidden sm:list-item" />
          <BreadcrumbItem className="min-w-0">
            <BreadcrumbPage className="truncate">
              {current.label}
            </BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>

      <div className="ml-auto flex min-w-0 items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="hidden lg:inline-flex"
          onClick={onOpenCommand}
        >
          <Search />
          Navigate
          <Kbd>⌘K</Kbd>
        </Button>

        <Badge
          variant={phase === "degraded" ? "destructive" : "outline"}
          className="hidden sm:inline-flex"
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
            className="w-[9rem] sm:w-[14rem]"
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
      className="ml-auto size-2 rounded-full bg-current opacity-60"
      aria-label={phaseLabel(phase)}
      title={phaseLabel(phase)}
    />
  )
}

function phaseLabel(phase: DesktopShellPhase) {
  return phase[0].toUpperCase() + phase.slice(1)
}
