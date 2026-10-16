import {
  ArrowUpRight,
  Laptop,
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
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { DesktopDevRestartIndicator } from "../operator/dev-restart-lifecycle"
import { DesktopPresentationControls } from "../presentation/controls"
import { useDesktopPresentation } from "../presentation/state"
import { phaseLabel } from "./navigation-model"
import { DesktopRuntimeStatusBadge } from "./runtime-status-badge"
import { useDesktopTitlebarSlots } from "./titlebar-slots"
import { DesktopTunnelReconnectControl } from "./tunnel-reconnect-control"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

export function DesktopHeader({
  phase,
  onRefresh,
  onOpenRuntime,
  tunnel,
  tunnelOpen,
  onTunnelOpenChange,
  showTunnel,
  presentationOpen,
  onPresentationOpenChange,
  onOpenAppearance,
}: {
  phase: DesktopShellPhase
  onRefresh: () => void
  onOpenRuntime: () => void
  tunnel: TunnelReconnectModel
  tunnelOpen: boolean
  onTunnelOpenChange: (open: boolean) => void
  showTunnel: boolean
  presentationOpen: boolean
  onPresentationOpenChange: (open: boolean) => void
  onOpenAppearance: () => void
}) {
  const { preferences } = useDesktopPresentation()
  const { setHeaderPageActions } = useDesktopTitlebarSlots()
  return (
    <header
      data-desktop-canvas-header
      className={cn(
        "relative flex h-14 shrink-0 items-center gap-3 border-b bg-background px-3 sm:px-5",
        preferences.mode === "canvas" && "bg-background/65 backdrop-blur-sm"
      )}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <SidebarTrigger
            data-desktop-sidebar-trigger="header"
            aria-label="Toggle Sidebar"
          />
        </TooltipTrigger>
        <TooltipContent side="bottom">Toggle sidebar</TooltipContent>
      </Tooltip>
      <Separator orientation="vertical" className="h-5! self-center!" />
      <ScrollArea
        className="h-10 min-w-0 flex-1"
        scrollbarOrientation="horizontal"
      >
        <div
          data-desktop-header-page-controls
          className="flex h-10 w-max items-center gap-2"
        >
          {showTunnel && (
            <DesktopTunnelReconnectControl
              model={tunnel}
              open={tunnelOpen}
              onOpenChange={onTunnelOpenChange}
            />
          )}
          <div
            ref={setHeaderPageActions}
            data-desktop-header-page-actions
            className="flex items-center"
          />
        </div>
      </ScrollArea>
      <DesktopHeaderActions
        className="ml-auto"
        phase={phase}
        onRefresh={onRefresh}
        onOpenRuntime={onOpenRuntime}
        presentationOpen={presentationOpen}
        onPresentationOpenChange={onPresentationOpenChange}
        onOpenAppearance={onOpenAppearance}
      />
    </header>
  )
}

export function DesktopHeaderActions({
  phase,
  onRefresh,
  onOpenRuntime,
  presentationOpen,
  onPresentationOpenChange,
  onOpenAppearance,
  className,
  compact = false,
}: {
  phase: DesktopShellPhase
  onRefresh: () => void
  onOpenRuntime: () => void
  presentationOpen: boolean
  onPresentationOpenChange: (open: boolean) => void
  onOpenAppearance: () => void
  className?: string
  compact?: boolean
}) {
  const { preferences } = useDesktopPresentation()
  return (
    <div
      data-desktop-header-actions-layout={compact ? "titlebar" : "header"}
      className={cn(
        "flex shrink-0 items-center",
        compact ? "gap-1" : "gap-2",
        className
      )}
    >
      <DesktopDevRestartIndicator onOpenRuntime={onOpenRuntime} />
      <Tooltip>
        <TooltipTrigger asChild>
          <DesktopRuntimeStatusBadge
            phase={phase}
            compact={compact}
            onClick={onOpenRuntime}
          />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          View runtime details · {phaseLabel(phase)}
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            className={compact ? "[&_svg]:size-3.5" : undefined}
            aria-label="Refresh runtime targets"
            onClick={onRefresh}
          >
            <RefreshCw />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Refresh runtime targets</TooltipContent>
      </Tooltip>

      <Popover open={presentationOpen} onOpenChange={onPresentationOpenChange}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                size="icon-sm"
                variant={
                  preferences.mode === "canvas" ? "secondary" : "outline"
                }
                className={compact ? "[&_svg]:size-3.5" : undefined}
                aria-label="Customize Desktop appearance"
                aria-expanded={presentationOpen}
              >
                <Palette />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {preferences.mode === "canvas"
              ? "Canvas mode active · customize appearance"
              : "Customize Desktop appearance"}
          </TooltipContent>
        </Tooltip>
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
