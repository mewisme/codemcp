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

import { useTheme } from "@/components/layout/theme-provider"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "@/lib/utils"

import { DesktopPresentationControls } from "../presentation/controls"
import { useDesktopPresentation } from "../presentation/state"
import type { DesktopShellPhase } from "../runtime-shell"
import { phaseLabel } from "./navigation-model"

export function DesktopHeader({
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
