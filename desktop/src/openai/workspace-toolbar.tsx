import {
  Eye,
  EyeOff,
  LogIn,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  TerminalSquare,
} from "lucide-react"
import type { Dispatch, SetStateAction } from "react"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { DesktopAgentSurface } from "@/native"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "@/shell/page-header-actions"

import type { useOpenAIAgents } from "./use-openai-agents"
import type { useOpenAIAppearance } from "./use-openai-appearance"
import type { useOpenAIPrompts } from "./use-openai-prompts"
import type { useOpenAISession } from "./use-openai-session"

type Props = ReturnType<typeof useOpenAISession> &
  ReturnType<typeof useOpenAIAppearance> &
  ReturnType<typeof useOpenAIPrompts> &
  Pick<
    ReturnType<typeof useOpenAIAgents>,
    "children" | "hiddenRunning" | "setHidden"
  > & {
    connected: boolean
    primary?: DesktopAgentSurface
    primaryId?: string
    menuPresentationReady: boolean
    detailsOpen: boolean
    setDetailsOpen: Dispatch<SetStateAction<boolean>>
    collapsed: boolean
    onCollapsedChange: (value: boolean) => void
    obscured: boolean
    resizePhase: "idle" | "dragging" | "settling"
    setPrimaryRevealNonce: Dispatch<SetStateAction<number>>
    refresh: () => void
  }

export function OpenAIWorkspaceToolbar({
  connected,
  verifiedSurfaceReady,
  chatGPTStatus,
  primaryId,
  signingIn,
  login,
  promptScopeMenuOpen,
  menuPresentationReady,
  setPromptScopeMenuOpen,
  promptWorkspaceId,
  promptWorkspaces,
  promptDefinitions,
  selectPromptWorkspace,
  refresh,
  detailsOpen,
  setDetailsOpen,
  primary,
  preferences,
  syncCanvas,
  canvasWallpaper,
  wallpaperStatus,
  webviewEffect,
  canvasEffectActive,
  currentEffectStatus,
  children,
  hiddenRunning,
  setHidden,
  collapsed,
  onCollapsedChange,
  obscured,
  resizePhase,
  setPrimaryRevealNonce,
}: Props) {
  return (
    <DesktopPageHeaderActions>
      {connected &&
        chatGPTStatus?.desktop_host_available &&
        chatGPTStatus.enabled &&
        !chatGPTStatus.desktop_primary_attached &&
        !primaryId && (
          <DesktopPageActionTooltip
            label={
              signingIn
                ? "Checking ChatGPT sign-in"
                : chatGPTStatus.desktop_profile_ready
                  ? "Reopen ChatGPT"
                  : "Sign in to ChatGPT"
            }
          >
            <DesktopPageActionButton
              size="sm"
              aria-label={
                signingIn
                  ? "Checking ChatGPT sign-in"
                  : chatGPTStatus.desktop_profile_ready
                    ? "Reopen ChatGPT"
                    : "Sign in to ChatGPT"
              }
              variant={
                chatGPTStatus.desktop_profile_ready ? "outline" : "default"
              }
              disabled={signingIn}
              onClick={() => void login()}
            >
              {signingIn ? <RefreshCw className="animate-spin" /> : <LogIn />}
              <span data-desktop-action-label>
                {signingIn
                  ? chatGPTStatus.desktop_profile_ready
                    ? "Restoring ChatGPT session"
                    : "Checking ChatGPT sign-in"
                  : chatGPTStatus.desktop_profile_ready
                    ? "Reopen ChatGPT"
                    : "Sign in to ChatGPT"}
              </span>
            </DesktopPageActionButton>
          </DesktopPageActionTooltip>
        )}
      {connected && (
        <DropdownMenu
          open={promptScopeMenuOpen && menuPresentationReady}
          onOpenChange={setPromptScopeMenuOpen}
        >
          <DesktopPageActionTooltip label="Select Prompt workspace">
            <DropdownMenuTrigger asChild>
              <DesktopPageActionButton
                size="sm"
                variant="outline"
                aria-label="Select Prompt workspace"
                title="Use /name followed by Space in the primary ChatGPT composer"
              >
                <TerminalSquare />
                <span data-desktop-action-label className="hidden md:inline">
                  Prompts ·{" "}
                  {promptWorkspaceId
                    ? (promptWorkspaces
                        .find((item) => item.id === promptWorkspaceId)
                        ?.path.split("/")
                        .filter(Boolean)
                        .at(-1) ?? "Workspace")
                    : "Global"}
                </span>
              </DesktopPageActionButton>
            </DropdownMenuTrigger>
          </DesktopPageActionTooltip>
          <DropdownMenuContent
            align="end"
            className="max-h-80 w-72 overflow-y-auto"
          >
            <DropdownMenuLabel>Prompt expansion scope</DropdownMenuLabel>
            <div className="px-2 pb-2 text-xs text-muted-foreground">
              Type /c for suggestions, then /name and Space to insert. Workspace
              Prompts override global Prompts with the same name.
            </div>
            <DropdownMenuRadioGroup
              value={promptWorkspaceId}
              onValueChange={(value) => {
                selectPromptWorkspace(value)
              }}
            >
              <DropdownMenuRadioItem value="">
                Global only
              </DropdownMenuRadioItem>
              {promptWorkspaces.map((item) => (
                <DropdownMenuRadioItem key={item.id} value={item.id}>
                  <span className="truncate" title={item.path}>
                    {item.path}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <div className="px-2 py-1 text-xs text-muted-foreground">
              {promptDefinitions.length} available Prompts
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <DesktopPageActionTooltip label="Refresh OpenAI workspace">
        <DesktopPageActionButton
          variant="outline"
          size="icon-sm"
          aria-label="Refresh OpenAI workspace"
          title="Refresh OpenAI workspace"
          onClick={() => refresh()}
        >
          <RefreshCw />
        </DesktopPageActionButton>
      </DesktopPageActionTooltip>
      <DropdownMenu
        open={detailsOpen && menuPresentationReady}
        onOpenChange={setDetailsOpen}
      >
        <DesktopPageActionTooltip label="OpenAI workspace details and actions">
          <DropdownMenuTrigger asChild>
            <DesktopPageActionButton
              size="icon-sm"
              variant="outline"
              aria-label="OpenAI workspace details and actions"
            >
              <MoreHorizontal />
            </DesktopPageActionButton>
          </DropdownMenuTrigger>
        </DesktopPageActionTooltip>
        <DropdownMenuContent
          align="end"
          className="w-64 min-w-64 bg-popover/95 backdrop-blur-xl"
        >
          <DropdownMenuLabel>Workspace status</DropdownMenuLabel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
            <span className="truncate text-muted-foreground">ChatGPT</span>
            <span className="text-right font-medium whitespace-nowrap">
              {verifiedSurfaceReady
                ? "Connected"
                : chatGPTStatus?.desktop_primary_attached &&
                    !chatGPTStatus.desktop_profile_ready
                  ? "Verifying session"
                  : "Disconnected"}
            </span>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
            <span className="truncate text-muted-foreground">
              Primary surface
            </span>
            <span className="text-right font-medium whitespace-nowrap">
              {primary ? "Attached" : "Not attached"}
            </span>
          </div>
          {preferences.mode === "canvas" && (
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">
                Canvas sync
              </span>
              <span className="text-right font-medium whitespace-nowrap">
                {syncCanvas ? "On" : "Off"}
              </span>
            </div>
          )}
          {syncCanvas && (
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">
                Canvas wallpaper
              </span>
              <span className="text-right font-medium whitespace-nowrap">
                {!canvasWallpaper
                  ? "Preparing image"
                  : wallpaperStatus === "injected"
                    ? "Injected"
                    : wallpaperStatus === "retrying"
                      ? "Retrying"
                      : "Applying"}
              </span>
            </div>
          )}
          {syncCanvas && (
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
              <span className="truncate text-muted-foreground">
                Canvas effect sync
              </span>
              <span className="text-right font-medium whitespace-nowrap">
                {webviewEffect === "none"
                  ? "Not supported or selected"
                  : currentEffectStatus === "applied"
                    ? canvasEffectActive
                      ? "Applied"
                      : "Paused"
                    : currentEffectStatus === "retrying"
                      ? "Retrying"
                      : "Applying"}
              </span>
            </div>
          )}
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 text-xs">
            <span className="truncate text-muted-foreground">
              Managed agents
            </span>
            <span className="text-right font-medium whitespace-nowrap">
              {children.length}
            </span>
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            {hiddenRunning > 0 && (
              <DropdownMenuItem onSelect={() => setHidden([])}>
                <EyeOff /> Show hidden agents ({hiddenRunning})
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => onCollapsedChange(!collapsed)}>
              {collapsed ? <PanelRightOpen /> : <PanelRightClose />}
              {collapsed ? "Expand agents" : "Collapse agents"}
            </DropdownMenuItem>
            {connected && primaryId && (
              <DropdownMenuItem
                disabled={obscured || resizePhase !== "idle"}
                onSelect={() => setPrimaryRevealNonce((value) => value + 1)}
              >
                <Eye />
                Reveal primary WebView
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </DesktopPageHeaderActions>
  )
}
