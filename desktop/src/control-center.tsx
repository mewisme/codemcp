import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react"
import { cn } from "@/lib/utils"
import { toast } from "sonner"
import {
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  Laptop,
  LoaderCircle,
  Moon,
  Palette,
  RefreshCw,
  Settings2,
  Sun,
} from "lucide-react"
import { useLocation, useNavigate } from "react-router-dom"
import { useTheme } from "@/components/layout/theme-provider"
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
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { RuntimeClient } from "@/lib/runtime-client"
import { useRuntimeClient } from "@/lib/runtime-client-context"
import { RuntimeClientProvider } from "@/lib/runtime-client-provider"

import {
  DesktopRuntimeClient,
  type DesktopRuntimeBinding,
} from "./runtime-client"
import { DesktopApprovalAttention } from "./approval-attention"
import { DesktopLauncherSettings } from "./lifecycle/settings"
import {
  DesktopAboutSection,
  DesktopDeveloperSettings,
} from "./lifecycle/developer-options"
import { useDesktopDeveloperMode } from "./lifecycle/developer-mode"
import { DesktopNotificationSettings } from "./lifecycle/notification-settings"
import { DesktopRuntimeToast } from "./runtime-toast"
import { useDesktopNativeNavigation } from "./lifecycle/navigation"
import {
  isDesktopRoute,
  type DesktopRoutePath,
  useDesktopLayoutState,
} from "./layout-state"
import {
  DesktopCanvasPageEffect,
  DesktopPageTitle,
} from "./presentation/canvas-hero"
import {
  DesktopPresentationControls,
  DesktopPresentationSettings,
} from "./presentation/controls"
import { useDesktopPresentation } from "./presentation/state"
import { useDesktopRuntimeShell, type DesktopShellPhase } from "./runtime-shell"
import type { DesktopSetupClient } from "./setup/client"
import { setDesktopSurfaceRouteActive } from "./native"
import { DesktopShellFrame } from "./shell/frame"
import { DesktopShellRoutes } from "./shell/routes"
import { DesktopSidebar } from "./shell/navigation"
import {
  activeDesktopNavigationPath,
  navigation,
  primaryNavigation,
  pageDescriptions,
  phaseLabel,
} from "./shell/navigation-model"

const DesktopSetupDashboard = lazy(() =>
  import("./setup/dashboard").then((module) => ({
    default: module.DesktopSetupDashboard,
  }))
)

const sidebarStyle = {
  "--sidebar-width": "15.5rem",
  "--sidebar-width-icon": "3.25rem",
} as CSSProperties

const unavailableRuntimeSession: DesktopRuntimeBinding = { targetId: "" }

type SettingsSection = "appearance" | "desktop" | "setup"
type DesktopSettingsSection = "general" | "notifications"

const settingsSections: Record<
  SettingsSection,
  { label: string; description: string }
> = {
  appearance: {
    label: "Appearance",
    description: "Make the workspace your own",
  },
  desktop: {
    label: "Desktop",
    description: "Launcher, notifications and window preferences",
  },
  setup: {
    label: "Setup",
    description: "Runtime configuration and readiness",
  },
}

export function DesktopControlCenter({
  setupClient,
}: {
  setupClient: DesktopSetupClient
}) {
  const runtimeClient = useRuntimeClient()
  return (
    <DesktopShellFrame>
      <DesktopControlCenterShell
        setupClient={setupClient}
        runtimeClient={runtimeClient}
      />
    </DesktopShellFrame>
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
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("appearance")
  const { enabled: developerModeEnabled, setEnabled: setDeveloperModeEnabled } =
    useDesktopDeveloperMode()
  const { preferences } = useDesktopPresentation()

  const runtime = useDesktopRuntimeShell(setupClient)
  const sessionTargetId = runtime.session?.targetId ?? ""
  const sessionGeneration = runtime.session?.generation
  const sessionRunId = runtime.session?.runId
  const session = useMemo(
    () =>
      sessionTargetId && sessionGeneration !== undefined && sessionRunId
        ? {
            targetId: sessionTargetId,
            generation: sessionGeneration,
            runId: sessionRunId,
          }
        : null,
    [sessionTargetId, sessionGeneration, sessionRunId]
  )
  const operatorTarget = session?.targetId ?? ""
  const { selectTarget, targets, snapshot } = runtime
  const activeTargetId = snapshot?.active_target_id
  const operatorConnection = runtime.snapshot?.connection ?? {
    phase: "disconnected" as const,
    control_connected: false,
    stream_connected: false,
    reconnect_attempt: 0,
    runtime_replacements: 0,
  }
  const [approvalOpen, setApprovalOpen] = useState(false)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const webviewObscured =
    commandOpen || presentationOpen || approvalOpen || workspaceMenuOpen
  const boundRuntimeClient = useMemo(
    () =>
      runtimeClient instanceof DesktopRuntimeClient
        ? runtimeClient.withBinding(session ?? unavailableRuntimeSession)
        : runtimeClient,
    [runtimeClient, session]
  )
  const boundSetupClient = useMemo(
    () =>
      setupClient.withRuntimeSession?.(session ?? unavailableRuntimeSession) ??
      setupClient,
    [setupClient, session]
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
    const handleOpenCommand = () => setCommandOpen(true)
    window.addEventListener("desktop:open-command", handleOpenCommand)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      window.removeEventListener("desktop:open-command", handleOpenCommand)
    }
  }, [])

  const activePath = activeDesktopNavigationPath(location.pathname)
  const [parkingReceipt, setParkingReceipt] = useState<{
    path: string
    ready: boolean
  } | null>(null)
  const overlayReady =
    activePath !== "/openai" ||
    (webviewObscured &&
      parkingReceipt?.path === activePath &&
      parkingReceipt.ready)
  useLayoutEffect(() => {
    // Native children sit above all React routes. The shell route is the
    // authority even when a former presenter has a pending show/reconcile.
    // Only show React portals after Tauri confirms the Win32 placement.
    let cancelled = false
    // Clear the previous receipt before the next paint without a synchronous
    // state update in the layout effect. A rapid close/reopen must re-park.
    queueMicrotask(() => {
      if (!cancelled) setParkingReceipt(null)
    })
    void setDesktopSurfaceRouteActive(
      activePath === "/openai" && !webviewObscured
    )
      .then(() => {
        if (!cancelled && activePath === "/openai" && webviewObscured)
          setParkingReceipt({ path: activePath, ready: true })
      })
      .catch(() => {
        if (!cancelled && activePath === "/openai" && webviewObscured)
          toast.error(
            "Unable to move ChatGPT behind the Desktop dialog. Try again or open Approvals."
          )
      })
    return () => {
      cancelled = true
    }
  }, [activePath, webviewObscured])
  const current = useMemo(
    () =>
      navigation.find((item) => item.path === activePath) ??
      primaryNavigation[0],
    [activePath]
  )
  const settingsContext =
    location.pathname === "/settings" ? settingsSections[settingsSection] : null

  const go = useCallback(
    (path: DesktopRoutePath) => {
      setCommandOpen(false)
      navigate(path)
    },
    [navigate]
  )

  const reviewApproval = useCallback(
    (workspaceId: string, requestId: string) => {
      const query = new URLSearchParams({
        workspace_id: workspaceId,
        resource_id: requestId,
      })
      navigate(`/approvals?${query}`)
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

  return (
    <RuntimeClientProvider client={boundRuntimeClient}>
      <TooltipProvider>
        <SidebarProvider
          open={layout.sidebarOpen}
          onOpenChange={(sidebarOpen) => updateLayout({ sidebarOpen })}
          style={sidebarStyle}
          className={cn(
            "desktop-shell-sidebar h-full min-h-0 overflow-hidden bg-background",
            preferences.mode === "canvas" &&
              "desktop-canvas-mode bg-transparent"
          )}
        >
          <DesktopSidebar
            activePath={activePath}
            phase={runtime.phase}
            activeTargetName={runtime.activeTarget?.name}
            canvasMode={preferences.mode === "canvas"}
            onNavigate={go}
          />

          <SidebarInset
            className={cn(
              "min-h-0 w-0 min-w-0 flex-1 overflow-hidden",
              preferences.mode === "canvas" && "bg-background/50"
            )}
          >
            <DesktopHeader
              sidebarOpen={layout.sidebarOpen}
              phase={runtime.phase}
              onRefresh={() => void runtime.refresh()}
              onOpenRuntime={() => go("/runtime")}
              presentationOpen={presentationOpen && overlayReady}
              onPresentationOpenChange={setPresentationOpen}
              onOpenAppearance={() => {
                setPresentationOpen(false)
                setSettingsSection("appearance")
                go("/settings")
              }}
            />

            <DesktopCanvasPageEffect
              nativeSurface={location.pathname === "/openai"}
              className={cn(
                "min-h-0 flex-1 bg-muted/25",
                preferences.mode === "canvas" && "bg-transparent"
              )}
            >
              <div
                className={
                  location.pathname === "/openai"
                    ? "mx-auto flex h-full min-h-0 w-full flex-col p-3 sm:p-4"
                    : "mx-auto w-full max-w-[92rem] p-4 sm:p-6 xl:px-8"
                }
              >
                <DesktopRuntimeToast
                  phase={runtime.phase}
                  error={runtime.error}
                  target={
                    runtime.targets.find(
                      (item) => item.target_id === runtime.selectedTargetId
                    ) ?? null
                  }
                  connection={operatorConnection}
                  attachment={runtime.attachment}
                  onRefresh={() => void runtime.refresh()}
                  onNavigate={go}
                />
                <DesktopPageTitle
                  title={settingsContext?.label ?? current.label}
                  subtitle={
                    settingsContext?.description ??
                    pageDescriptions[current.path]
                  }
                  target={runtime.activeTarget?.name}
                />
                <DesktopShellRoutes
                  activePath={activePath}
                  layout={layout}
                  updateLayout={updateLayout}
                  runtime={runtime}
                  boundRuntimeClient={boundRuntimeClient}
                  session={session}
                  operatorConnection={operatorConnection}
                  webviewObscured={webviewObscured}
                  overlayReady={overlayReady}
                  onWorkspaceMenuOpenChange={setWorkspaceMenuOpen}
                  settingsPage={
                    <DesktopSettingsPage
                      setupClient={boundSetupClient}
                      session={session}
                      onSelectRuntimeTarget={selectTarget}
                      section={settingsSection}
                      onSectionChange={setSettingsSection}
                      developerModeEnabled={developerModeEnabled}
                      onDeveloperModeUnlock={() => {
                        setDeveloperModeEnabled(true)
                        toast.success("Developer mode unlocked")
                      }}
                      onDeveloperModeDisable={() =>
                        setDeveloperModeEnabled(false)
                      }
                    />
                  }
                />
              </div>
            </DesktopCanvasPageEffect>
          </SidebarInset>

          <DesktopCommandPalette
            open={commandOpen && overlayReady}
            currentPath={location.pathname}
            onOpenChange={setCommandOpen}
            onNavigate={go}
          />
          <DesktopApprovalAttention
            connected={runtime.phase === "connected"}
            targetId={operatorTarget}
            generation={session?.generation}
            runId={session?.runId}
            onOpenChange={setApprovalOpen}
            presentationReady={overlayReady}
            onReview={reviewApproval}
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
    </RuntimeClientProvider>
  )
}

function DesktopSettingsPage({
  setupClient,
  session,
  onSelectRuntimeTarget,
  section,
  onSectionChange,
  developerModeEnabled,
  onDeveloperModeUnlock,
  onDeveloperModeDisable,
}: {
  setupClient: DesktopSetupClient
  session: DesktopRuntimeBinding | null
  onSelectRuntimeTarget: (targetId: string) => Promise<boolean>
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  developerModeEnabled: boolean
  onDeveloperModeUnlock: () => void
  onDeveloperModeDisable: () => void
}) {
  const [desktopSection, setDesktopSection] =
    useState<DesktopSettingsSection>("general")

  return (
    <Tabs
      value={section}
      onValueChange={(value) => onSectionChange(value as SettingsSection)}
      className="min-w-0 gap-4"
    >
      <TabsList
        variant="line"
        aria-label="Settings sections"
        className="h-auto max-w-full flex-wrap justify-start gap-3"
      >
        <TabsTrigger value="appearance">Appearance</TabsTrigger>
        <TabsTrigger value="desktop">Desktop</TabsTrigger>
        <TabsTrigger value="setup">Setup</TabsTrigger>
      </TabsList>
      <TabsContent value="appearance">
        <DesktopPresentationSettings />
      </TabsContent>
      <TabsContent value="desktop">
        <Tabs
          value={desktopSection}
          onValueChange={(value) =>
            setDesktopSection(value as DesktopSettingsSection)
          }
          className="min-w-0 gap-4"
        >
          <TabsList
            variant="line"
            aria-label="Desktop sections"
            className="h-9 max-w-full justify-start gap-1"
          >
            <TabsTrigger value="general" className="px-3">
              General
            </TabsTrigger>
            <TabsTrigger value="notifications" className="px-3">
              Notifications
            </TabsTrigger>
          </TabsList>
          <TabsContent value="general">
            <div className="flex flex-col gap-4">
              <DesktopLauncherSettings
                footer={
                  <DesktopAboutSection
                    developerModeEnabled={developerModeEnabled}
                    onUnlock={onDeveloperModeUnlock}
                  />
                }
              />
              {developerModeEnabled && (
                <DesktopDeveloperSettings onDisable={onDeveloperModeDisable} />
              )}
            </div>
          </TabsContent>
          <TabsContent value="notifications">
            <DesktopNotificationSettings />
          </TabsContent>
        </Tabs>
      </TabsContent>
      <TabsContent
        forceMount
        value="setup"
        className="data-[state=inactive]:hidden"
      >
        {session ? (
          <DesktopSetupDashboard
            key={`${session.targetId}:${session.generation}:${session.runId}`}
            client={setupClient}
            session={session}
            onSelectRuntimeTarget={onSelectRuntimeTarget}
          />
        ) : (
          <div
            role="status"
            className="rounded-lg border bg-card p-4 text-sm text-muted-foreground"
          >
            Runtime session is not ready. Configuration becomes available after
            the active runtime reconnects.
          </div>
        )}
      </TabsContent>
    </Tabs>
  )
}

function DesktopHeader({
  sidebarOpen,
  phase,
  onRefresh,
  onOpenRuntime,
  presentationOpen,
  onPresentationOpenChange,
  onOpenAppearance,
}: {
  sidebarOpen: boolean
  phase: DesktopShellPhase
  onRefresh: () => void
  onOpenRuntime: () => void
  presentationOpen: boolean
  onPresentationOpenChange: (open: boolean) => void
  onOpenAppearance: () => void
}) {
  const { preferences } = useDesktopPresentation()
  return (
    <header
      data-desktop-canvas-header
      className={cn(
        "relative flex h-14 shrink-0 items-center gap-3 border-b bg-background px-3 sm:px-5",
        preferences.mode === "canvas" && "bg-background/65 backdrop-blur-sm"
      )}
    >
      <SidebarTrigger
        data-desktop-sidebar-trigger="header"
        className={cn(!sidebarOpen && "md:hidden")}
      />
      <Separator
        orientation="vertical"
        className={cn("h-5! self-center!", !sidebarOpen && "md:hidden")}
      />
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <Button
          data-desktop-runtime-status
          variant="outline"
          size="sm"
          className={cn("h-8 gap-1.5 rounded-full px-2.5", phaseTone(phase))}
          aria-label={`Runtime status: ${phaseLabel(phase)}`}
          title={`View runtime details · ${phaseLabel(phase)}`}
          onClick={onOpenRuntime}
        >
          <ConnectionStatusIcon phase={phase} />
          <span>{phaseLabel(phase)}</span>
        </Button>

        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh runtime targets"
          title="Refresh runtime targets"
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
            sideOffset={8}
            className="w-[21rem] max-w-[calc(100vw-1.5rem)] gap-0 overflow-hidden p-0"
          >
            <div className="flex items-center gap-3 border-b px-4 py-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
                <Palette className="size-4 text-muted-foreground" />
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <p className="text-sm font-semibold">Appearance</p>
                <p className="text-xs text-muted-foreground">
                  Display, effects, and theme
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-3 px-4 py-3">
              <DesktopPresentationControls compact />
              <Separator />
              <div className="flex flex-col gap-2">
                <p className="text-sm font-medium">Theme</p>
                <DesktopThemeToggle />
              </div>
            </div>
            <div className="border-t bg-muted/25 px-2 py-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-9 w-full justify-between px-2.5"
                onClick={onOpenAppearance}
              >
                <span className="flex items-center gap-2">
                  <Settings2 data-icon="inline-start" />
                  Appearance settings
                </span>
                <ArrowUpRight data-icon="inline-end" />
              </Button>
            </div>
          </PopoverContent>
        </Popover>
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
      className="grid w-full grid-cols-3"
    >
      <ToggleGroupItem
        value="light"
        aria-label="Light theme"
        className="w-full min-w-0"
      >
        <Sun data-icon="inline-start" />
        Light
      </ToggleGroupItem>
      <ToggleGroupItem
        value="dark"
        aria-label="Dark theme"
        className="w-full min-w-0"
      >
        <Moon data-icon="inline-start" />
        Dark
      </ToggleGroupItem>
      <ToggleGroupItem
        value="system"
        aria-label="System theme"
        className="w-full min-w-0"
      >
        <Laptop data-icon="inline-start" />
        System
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

function ConnectionStatusIcon({ phase }: { phase: DesktopShellPhase }) {
  if (
    phase === "discovering" ||
    phase === "connecting" ||
    phase === "reconnecting"
  ) {
    return <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
  }
  if (phase === "connected") {
    return <CircleCheck aria-hidden="true" className="size-3.5" />
  }
  if (phase === "degraded") {
    return <CircleAlert aria-hidden="true" className="size-3.5" />
  }
  return <CircleX aria-hidden="true" className="size-3.5" />
}

function phaseTone(phase: DesktopShellPhase) {
  if (phase === "connected") {
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
  }
  if (phase === "degraded") {
    return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400"
  }
  if (phase === "disconnected") {
    return "border-destructive/30 bg-destructive/10 text-destructive"
  }
  return "border-border bg-muted/50 text-muted-foreground"
}
