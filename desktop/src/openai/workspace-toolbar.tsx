import {
  ArrowDownToLine,
  Check,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Globe2,
  LoaderCircle,
  LogIn,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Search,
  TerminalSquare,
} from "lucide-react"
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useState,
} from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import type { ScopedPrompt } from "@/lib/api-types"
import type { DesktopAgentSurface } from "@/native"
import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "@/shell/page-header-actions"

import { LoginProgress } from "./login-progress"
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

export function PromptPickerDialog({
  open,
  onOpenChange,
  trigger,
  workspaces,
  workspaceId,
  prompts,
  loading,
  injectingPromptName,
  primaryReady,
  onSelectWorkspace,
  onInjectPrompt,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  trigger: ReactNode
  workspaces: { id: string; path: string }[]
  workspaceId: string
  prompts: ScopedPrompt[]
  loading: boolean
  injectingPromptName: string | null
  primaryReady: boolean
  onSelectWorkspace: (id: string) => void
  onInjectPrompt: (
    name: string,
    args?: Record<string, string>
  ) => Promise<boolean>
}) {
  const [workspaceQuery, setWorkspaceQuery] = useState("")
  const [promptQuery, setPromptQuery] = useState("")
  const [selectedPrompt, setSelectedPrompt] = useState<string | null>(null)
  const [argumentValues, setArgumentValues] = useState<Record<string, string>>(
    {}
  )
  const workspacesFound = workspaces.filter((workspace) =>
    workspace.path.toLowerCase().includes(workspaceQuery.trim().toLowerCase())
  )
  const promptsFound = prompts.filter((prompt) =>
    (prompt.definition.name + " " + (prompt.definition.description ?? ""))
      .toLowerCase()
      .includes(promptQuery.trim().toLowerCase())
  )
  const changeOpen = (nextOpen: boolean) => {
    onOpenChange(nextOpen)
    if (!nextOpen) {
      setWorkspaceQuery("")
      setPromptQuery("")
      setSelectedPrompt(null)
      setArgumentValues({})
    }
  }
  const selectScope = (id: string) => {
    onSelectWorkspace(id)
    setPromptQuery("")
    setSelectedPrompt(null)
    setArgumentValues({})
  }
  const insert = (name: string, values: Record<string, string> = {}) => {
    void onInjectPrompt(name, values).then((success) => {
      if (success) changeOpen(false)
    })
  }
  const chosen = prompts.find(
    (prompt) => prompt.definition.name === selectedPrompt
  )

  const scrollClass =
    "h-[clamp(6rem,20dvh,10rem)] min-h-0 min-w-0 w-full pr-3 md:h-[min(43dvh,19rem)] [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DesktopPageActionTooltip label="Browse Prompts">
        <DialogTrigger asChild>{trigger}</DialogTrigger>
      </DesktopPageActionTooltip>
      <DialogContent
        data-prompt-scope-dialog
        className="flex max-h-[calc(100dvh-2rem)] min-h-0 w-[calc(100%-2rem)] min-w-0 flex-col gap-0 p-0 sm:max-w-3xl"
      >
        <DialogHeader className="min-w-0 shrink-0 gap-1.5 border-b px-5 py-4 pr-12">
          <DialogTitle>Insert Prompt</DialogTitle>
          <DialogDescription>
            Select a source and a Prompt to insert into the primary ChatGPT
            composer. Nothing is submitted automatically.
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 min-w-0 grid-cols-1 md:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
          <section
            aria-label="Prompt scopes"
            className="flex min-h-0 min-w-0 flex-col gap-3 border-b px-4 py-4 md:border-r md:border-b-0"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">Source</span>
              <span className="text-xs text-muted-foreground">
                {workspaces.length} workspaces
              </span>
            </div>
            <Button
              type="button"
              variant={workspaceId === "" ? "secondary" : "ghost"}
              className="h-auto w-full min-w-0 justify-start gap-3 px-3 py-2.5 text-left"
              onClick={() => selectScope("")}
              aria-pressed={workspaceId === ""}
            >
              <Globe2 className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">Global Prompts</span>
              {workspaceId === "" ? (
                <Check className="size-4 shrink-0" />
              ) : null}
            </Button>
            <Separator />
            <div className="relative min-w-0">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search Prompt workspaces"
                placeholder="Find workspace..."
                value={workspaceQuery}
                onChange={(event) => setWorkspaceQuery(event.target.value)}
                className="pl-9"
              />
            </div>
            <ScrollArea className={scrollClass}>
              <div className="flex w-full min-w-0 flex-col gap-1">
                {workspacesFound.map((workspace) => (
                  <Button
                    key={workspace.id}
                    type="button"
                    variant={
                      workspaceId === workspace.id ? "secondary" : "ghost"
                    }
                    className="h-auto w-full min-w-0 justify-start gap-2.5 px-3 py-2.5 text-left"
                    aria-pressed={workspaceId === workspace.id}
                    title={workspace.path}
                    onClick={() => selectScope(workspace.id)}
                  >
                    <FolderOpen className="size-4 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                      <span className="block w-full min-w-0 truncate text-sm font-medium">
                        {workspace.path.split("/").filter(Boolean).at(-1) ||
                          workspace.path}
                      </span>
                      <span className="block w-full min-w-0 truncate text-xs font-normal text-muted-foreground">
                        {workspace.path}
                      </span>
                    </span>
                    {workspaceId === workspace.id ? (
                      <Check className="size-4 shrink-0" />
                    ) : null}
                  </Button>
                ))}
                {workspacesFound.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    No matching workspaces
                  </p>
                ) : null}
              </div>
            </ScrollArea>
          </section>
          <section
            aria-label="Available Prompts"
            className="flex min-h-0 min-w-0 flex-col gap-3 px-4 py-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">Prompts</span>
              <span className="text-xs text-muted-foreground">
                {loading ? "Loading..." : prompts.length + " available"}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {workspaceId
                ? "Workspace Prompts override global Prompts with the same name."
                : "Showing global Prompts."}
            </p>
            <div className="relative min-w-0">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search Prompts"
                placeholder="Search Prompts..."
                value={promptQuery}
                onChange={(event) => setPromptQuery(event.target.value)}
                className="pl-9"
              />
            </div>
            <ScrollArea className={scrollClass}>
              <div className="flex w-full min-w-0 flex-col gap-1">
                {promptsFound.map((prompt) => (
                  <Button
                    key={prompt.definition.name}
                    type="button"
                    variant="ghost"
                    className="h-auto w-full min-w-0 justify-start gap-3 px-3 py-2.5 text-left"
                    disabled={
                      !primaryReady || Boolean(injectingPromptName) || loading
                    }
                    onClick={() => {
                      if ((prompt.definition.arguments ?? []).length === 0) {
                        insert(prompt.definition.name)
                      } else {
                        setSelectedPrompt(prompt.definition.name)
                        setArgumentValues({})
                      }
                    }}
                    aria-label={"Insert Prompt " + prompt.definition.name}
                  >
                    {injectingPromptName === prompt.definition.name ? (
                      <LoaderCircle className="size-4 shrink-0 animate-spin" />
                    ) : (
                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                      <span className="block w-full min-w-0 truncate font-medium">
                        /{prompt.definition.name}
                      </span>
                      <span className="block w-full min-w-0 truncate text-xs font-normal text-muted-foreground">
                        {prompt.definition.description ||
                          (prompt.scope === "global"
                            ? "Global Prompt"
                            : "Workspace Prompt")}
                      </span>
                    </span>
                    <ArrowDownToLine className="size-4 shrink-0 text-muted-foreground" />
                  </Button>
                ))}
                {!loading && promptsFound.length === 0 ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">
                    {promptQuery
                      ? "No matching Prompts"
                      : "No Prompts in this scope"}
                  </p>
                ) : null}
                {loading ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">
                    Loading Prompts...
                  </p>
                ) : null}
              </div>
            </ScrollArea>
            {chosen && (chosen.definition.arguments ?? []).length > 0 && (
              <div
                className="flex shrink-0 flex-col gap-2 rounded-md border p-3"
                aria-label="Prompt arguments"
              >
                <p className="text-xs font-medium">
                  /{chosen.definition.name} · Go-rendered arguments
                </p>
                {(chosen.definition.arguments ?? []).map((arg) => (
                  <div className="flex flex-col gap-1" key={arg.name}>
                    <label
                      htmlFor={"prompt-picker-" + arg.name}
                      className="text-xs"
                    >
                      {arg.name}
                      {arg.required ? " · required" : ""}
                    </label>
                    <Input
                      id={"prompt-picker-" + arg.name}
                      value={argumentValues[arg.name] ?? ""}
                      placeholder={arg.description}
                      onChange={(event) =>
                        setArgumentValues((old) => ({
                          ...old,
                          [arg.name]: event.target.value,
                        }))
                      }
                    />
                  </div>
                ))}
                <Button
                  size="sm"
                  disabled={
                    !primaryReady ||
                    Boolean(injectingPromptName) ||
                    (chosen.definition.arguments ?? []).some(
                      (arg) => arg.required && !argumentValues[arg.name]?.trim()
                    )
                  }
                  onClick={() => insert(chosen.definition.name, argumentValues)}
                >
                  Insert rendered Prompt into draft
                </Button>
              </div>
            )}
          </section>
        </div>
        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-t px-5 py-3 text-xs text-muted-foreground">
          <span>
            {primaryReady
              ? "Ready to insert into primary ChatGPT"
              : "Primary ChatGPT session is unavailable"}
          </span>
          <span>No message will be submitted</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function OpenAIWorkspaceToolbar({
  connected,
  verifiedSurfaceReady,
  chatGPTStatus,
  primaryId,
  signingIn,
  login,
  cancelLogin,
  cancelling,
  loginActive,
  promptScopeMenuOpen,
  menuPresentationReady,
  setPromptScopeMenuOpen,
  promptWorkspaceId,
  promptWorkspaces,
  promptDefinitions,
  promptsLoading,
  injectingPromptName,
  injectPrompt,
  cancelPendingPromptInjection,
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
  const [confirmSignIn, setConfirmSignIn] = useState(false)
  const promptButton = (
    <DesktopPageActionButton
      size="sm"
      variant="outline"
      aria-label="Browse Prompts"
      title="Browse workspace and global Prompts"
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
  )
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
              onClick={() =>
                // A verified profile is only reopened. A first sign-in needs an
                // explicit confirmation before Go launches the login.
                chatGPTStatus.desktop_profile_ready
                  ? void login()
                  : setConfirmSignIn(true)
              }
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
      {connected && loginActive && (
        <LoginProgress
          restoring={Boolean(chatGPTStatus?.desktop_profile_ready)}
          cancelling={cancelling}
          onCancel={() => void cancelLogin()}
        />
      )}
      <AlertDialog open={confirmSignIn} onOpenChange={setConfirmSignIn}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Sign in to ChatGPT?</AlertDialogTitle>
            <AlertDialogDescription>
              CodeMCP opens its private ChatGPT WebView so you can sign in. The
              session stays in this Desktop profile and the runtime only
              verifies that you are signed in. You can cancel while waiting.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Not now</AlertDialogCancel>
            <AlertDialogAction onClick={() => void login()}>
              Open sign-in
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {connected && (
        <PromptPickerDialog
          open={promptScopeMenuOpen && menuPresentationReady}
          onOpenChange={(open) => {
            setPromptScopeMenuOpen(open)
            if (!open) cancelPendingPromptInjection()
          }}
          trigger={promptButton}
          workspaces={promptWorkspaces}
          workspaceId={promptWorkspaceId}
          prompts={promptDefinitions}
          loading={promptsLoading}
          injectingPromptName={injectingPromptName}
          primaryReady={Boolean(primaryId)}
          onSelectWorkspace={selectPromptWorkspace}
          onInjectPrompt={injectPrompt}
        />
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
