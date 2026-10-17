import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger } from "@/components/ui/sidebar"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { useDesktopPresentation } from "../presentation/state"
import { DesktopSystemCenter } from "./system-center"
import { useDesktopTitlebarSlots } from "./titlebar-slots"
import { DesktopTunnelReconnectControl } from "./tunnel-reconnect-control"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

interface SystemActionsProps {
  phase: DesktopShellPhase
  target: RuntimeTargetView | null
  statusRunId?: string
  statusGeneration?: number
  tunnel: TunnelReconnectModel
  systemOpen: boolean
  onSystemOpenChange: (open: boolean) => void
  developerModeEnabled: boolean
  onRefresh: () => void
  onOpenRuntime: () => void
  onOpenActivity: () => void
  onOpenAppearance: () => void
  onOpenDeveloper: () => void
}

interface HeaderProps extends SystemActionsProps {
  tunnelOpen: boolean
  onTunnelOpenChange: (open: boolean) => void
  showTunnel: boolean
}

export function DesktopHeader({
  phase,
  target,
  statusRunId,
  statusGeneration,
  tunnel,
  tunnelOpen,
  onTunnelOpenChange,
  showTunnel,
  systemOpen,
  onSystemOpenChange,
  developerModeEnabled,
  onRefresh,
  onOpenRuntime,
  onOpenActivity,
  onOpenAppearance,
  onOpenDeveloper,
}: HeaderProps) {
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
        target={target}
        statusRunId={statusRunId}
        statusGeneration={statusGeneration}
        tunnel={tunnel}
        systemOpen={systemOpen}
        onSystemOpenChange={onSystemOpenChange}
        developerModeEnabled={developerModeEnabled}
        onRefresh={onRefresh}
        onOpenRuntime={onOpenRuntime}
        onOpenActivity={onOpenActivity}
        onOpenAppearance={onOpenAppearance}
        onOpenDeveloper={onOpenDeveloper}
      />
    </header>
  )
}

export function DesktopHeaderActions({
  phase,
  target,
  statusRunId,
  statusGeneration,
  tunnel,
  systemOpen,
  onSystemOpenChange,
  developerModeEnabled,
  onRefresh,
  onOpenRuntime,
  onOpenActivity,
  onOpenAppearance,
  onOpenDeveloper,
  className,
  compact = false,
}: SystemActionsProps & { className?: string; compact?: boolean }) {
  return (
    <div
      data-desktop-header-actions-layout={compact ? "titlebar" : "header"}
      className={cn("flex shrink-0 items-center gap-1", className)}
    >
      <DesktopSystemCenter
        phase={phase}
        target={target}
        statusRunId={statusRunId}
        statusGeneration={statusGeneration}
        tunnel={tunnel}
        open={systemOpen}
        onOpenChange={onSystemOpenChange}
        compact={compact}
        developerModeEnabled={developerModeEnabled}
        onRefresh={onRefresh}
        onOpenRuntime={onOpenRuntime}
        onOpenActivity={onOpenActivity}
        onOpenAppearance={onOpenAppearance}
        onOpenDeveloper={onOpenDeveloper}
      />
    </div>
  )
}
