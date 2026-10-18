import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  Command as CommandIcon,
  CornerDownLeft,
  Keyboard,
  Pin,
  PinOff,
  Search,
} from "lucide-react"
import { useMemo, useRef, useState } from "react"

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
} from "@/components/ui/command"
import { Kbd } from "@/components/ui/kbd"
import { Separator } from "@/components/ui/separator"
import { cn } from "@/lib/utils"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import type { RuntimeTargetView } from "../native/runtime"
import { useDesktopPresentation } from "../presentation/state"
import { createDesktopCommands } from "./command-center-catalog"
import {
  commandCategoryLabels,
  type CommandScope,
  commandScopeLabels,
  type DesktopCommand,
  parseCommandPrefix,
  persistCommandIds,
  readCommandIds,
  searchDesktopCommands,
  toggleCommandPinned,
  updateCommandRecent,
} from "./command-center-model"
import type { DesktopRoutePath } from "./layout-state"
import { activeDesktopNavigationPath, phaseLabel } from "./navigation-model"
import type { SettingsSection } from "./settings-model"

type CommandGroupModel = { label: string; items: DesktopCommand[] }

export function DesktopCommandPalette({
  open,
  currentPath,
  runtimePhase,
  runtimeTargets,
  selectedRuntimeTargetId,
  sidebarOpen,
  developerModeEnabled = false,
  onOpenChange,
  onNavigate,
  onRefreshRuntime,
  onSelectRuntimeTarget,
  onToggleSidebar,
  onOpenSettings,
}: {
  open: boolean
  currentPath: string
  runtimePhase: DesktopShellPhase
  runtimeTargets: RuntimeTargetView[]
  selectedRuntimeTargetId: string
  sidebarOpen: boolean
  developerModeEnabled?: boolean
  onOpenChange: (open: boolean) => void
  onNavigate: (path: DesktopRoutePath) => void
  onRefreshRuntime: () => void
  onSelectRuntimeTarget: (targetId: string) => void
  onToggleSidebar: () => void
  onOpenSettings: (section: SettingsSection) => void
}) {
  const { preferences, update: updatePresentation } = useDesktopPresentation()
  const { theme, setTheme } = useTheme()
  const [query, setQuery] = useState("")
  const [scope, setScope] = useState<CommandScope>("all")
  const [selected, setSelected] = useState("")
  const [recent, setRecent] = useState(() => readCommandIds("recent"))
  const [pinned, setPinned] = useState(() => readCommandIds("pinned"))
  const inputRef = useRef<HTMLInputElement>(null)
  const activePath = activeDesktopNavigationPath(currentPath)

  const commands = useMemo(
    () =>
      createDesktopCommands({
        activePath,
        runtimeTargets,
        selectedRuntimeTargetId,
        sidebarOpen,
        developerModeEnabled,
        preferences,
        theme,
        setTheme,
        updatePresentation,
        onNavigate,
        onRefreshRuntime,
        onSelectRuntimeTarget,
        onToggleSidebar,
        onOpenSettings,
      }),
    [
      activePath,
      runtimeTargets,
      selectedRuntimeTargetId,
      sidebarOpen,
      developerModeEnabled,
      preferences,
      theme,
      setTheme,
      updatePresentation,
      onNavigate,
      onRefreshRuntime,
      onSelectRuntimeTarget,
      onToggleSidebar,
      onOpenSettings,
    ]
  )

  const matches = useMemo(
    () => searchDesktopCommands(commands, scope, query),
    [commands, scope, query]
  )
  const groups = useMemo<CommandGroupModel[]>(() => {
    const used = new Set<string>()
    const take = (items: DesktopCommand[]) =>
      items.filter((item) => {
        if (used.has(item.id)) return false
        used.add(item.id)
        return true
      })
    const groups: CommandGroupModel[] = []
    const add = (label: string, items: DesktopCommand[]) => {
      const unique = take(items)
      if (unique.length) groups.push({ label, items: unique })
    }

    if (!query.trim() && scope === "all") {
      const ids = (list: string[]) =>
        list.flatMap((id) => matches.filter((item) => item.id === id))
      add("Pinned", ids(pinned))
      add("Recently used", ids(recent))
      add(
        "Quick actions",
        matches.filter((item) => item.category === "actions")
      )
      add(
        "Navigate",
        matches.filter((item) => item.category === "pages")
      )
      add(
        "Runtime targets",
        matches.filter((item) => item.category === "runtimes")
      )
      add(
        "Settings & appearance",
        matches.filter((item) => item.category === "preferences")
      )
    } else {
      for (const category of [
        "actions",
        "pages",
        "runtimes",
        "preferences",
      ] as const) {
        add(
          commandCategoryLabels[category],
          matches.filter((item) => item.category === category)
        )
      }
    }
    return groups
  }, [matches, pinned, query, recent, scope])
  const visible = groups.flatMap((group) => group.items)
  const selectedCommand =
    visible.find((item) => item.id === selected) ?? visible[0]
  const selectedPinned = selectedCommand
    ? pinned.includes(selectedCommand.id)
    : false

  const togglePin = (id: string) => {
    const next = toggleCommandPinned(pinned, id)
    setPinned(next)
    persistCommandIds("pinned", next)
  }
  const execute = (command: DesktopCommand) => {
    const next = updateCommandRecent(recent, command.id)
    setRecent(next)
    persistCommandIds("recent", next)
    onOpenChange(false)
    command.run()
  }
  const setSearch = (value: string) => {
    const prefix = parseCommandPrefix(value)
    if (prefix) {
      setScope(prefix.scope)
      setQuery(prefix.query)
    } else setQuery(value)
    setSelected("")
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="CodeMCP Command Center"
      description="Search pages, run Desktop actions and change preferences."
      surface="glass"
      className="top-1/2! w-[calc(100%-1.5rem)] max-w-none! -translate-y-1/2! gap-0 border border-border/80 shadow-2xl sm:max-w-[46rem]!"
    >
      <Command
        shouldFilter={false}
        value={selectedCommand?.id ?? ""}
        onValueChange={setSelected}
        className="gap-0 rounded-xl! bg-transparent! p-0"
        onKeyDown={(event) => {
          // Radix moves focus to actions and pin controls. Prefixes must work
          // from anywhere inside the command dialog, not just the text field.
          if (
            event.target !== inputRef.current &&
            !event.nativeEvent.isComposing &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey
          ) {
            const prefix = parseCommandPrefix(event.key)
            if (prefix) {
              event.preventDefault()
              setScope(prefix.scope)
              setQuery("")
              setSelected("")
              inputRef.current?.focus()
              return
            }
          }
          if (
            event.altKey &&
            event.key.toLowerCase() === "p" &&
            selectedCommand
          ) {
            event.preventDefault()
            togglePin(selectedCommand.id)
          }
          if (event.key === "Backspace" && !query && scope !== "all") {
            event.preventDefault()
            setScope("all")
          }
        }}
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1">
          <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground">
            <CommandIcon className="size-3.5" />
            <span>COMMAND CENTER</span>
          </div>
          <Kbd>ESC</Kbd>
        </div>
        <CommandInput
          ref={inputRef}
          autoFocus
          aria-label="Search CodeMCP commands"
          placeholder="Search commands, pages, and settings..."
          value={query}
          onValueChange={setSearch}
          className="h-8 text-sm"
        />
        <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
          {(
            ["all", "pages", "actions", "runtimes", "preferences"] as const
          ).map((item) => (
            <Button
              key={item}
              type="button"
              variant={scope === item ? "secondary" : "ghost"}
              size="xs"
              className="h-7 rounded-md px-2.5"
              aria-pressed={scope === item}
              onClick={() => {
                setScope(item)
                setSelected("")
                inputRef.current?.focus()
              }}
            >
              {commandScopeLabels[item]}
            </Button>
          ))}
          <span className="ml-auto hidden items-center gap-1 text-xs text-muted-foreground sm:flex">
            <Kbd>&gt;</Kbd> actions <Kbd>/</Kbd> pages <Kbd>@</Kbd> runtimes{" "}
            <Kbd>#</Kbd> settings
          </span>
        </div>
        <Separator />

        <div className="flex min-h-0 sm:divide-x sm:divide-border">
          <div className="min-w-0 flex-1 sm:w-[62%]">
            <CommandList className="max-h-[min(53vh,25rem)] min-h-40 scroll-py-2 p-2 sm:max-h-[min(58vh,27rem)]">
              <CommandEmpty>
                <div className="flex flex-col items-center gap-2 px-5 py-5">
                  <Search className="size-5 text-muted-foreground" />
                  <span className="font-medium">No matching commands</span>
                  <span className="text-xs text-muted-foreground">
                    Try another query or switch the search category.
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setQuery("")
                      setScope("all")
                    }}
                  >
                    Clear filters
                  </Button>
                </div>
              </CommandEmpty>
              {groups.map((group) => (
                <CommandGroup key={group.label} heading={group.label}>
                  {group.items.map((command) => {
                    const Icon = command.icon
                    const isPinned = pinned.includes(command.id)
                    return (
                      <CommandItem
                        key={command.id}
                        value={command.id}
                        onSelect={() => execute(command)}
                        className="min-h-11 gap-2.5 px-2.5 py-2"
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-background">
                          <Icon className="size-4 text-muted-foreground" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate font-medium">
                            {command.label}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {command.description}
                          </span>
                        </span>
                        <button
                          type="button"
                          aria-label={`${isPinned ? "Unpin" : "Pin"} ${command.label}`}
                          title={`${isPinned ? "Unpin" : "Pin"} command (Alt+P)`}
                          className={cn(
                            "rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                            !isPinned &&
                              "opacity-0 group-focus-within/command-item:opacity-100 group-hover/command-item:opacity-100"
                          )}
                          onClick={(event) => {
                            event.stopPropagation()
                            togglePin(command.id)
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ")
                              event.stopPropagation()
                          }}
                        >
                          {isPinned ? (
                            <PinOff className="size-3.5" />
                          ) : (
                            <Pin className="size-3.5" />
                          )}
                        </button>
                      </CommandItem>
                    )
                  })}
                </CommandGroup>
              ))}
            </CommandList>
          </div>

          <aside
            className="hidden min-w-0 flex-col gap-3 bg-muted/20 p-4 sm:flex sm:w-[38%]"
            aria-label="Command details"
          >
            {selectedCommand ? (
              <>
                <div className="flex size-11 items-center justify-center rounded-xl border bg-background shadow-xs">
                  <selectedCommand.icon className="size-5" />
                </div>
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {commandCategoryLabels[selectedCommand.category]}
                  </span>
                  <h3 className="text-sm font-semibold">
                    {selectedCommand.label}
                  </h3>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {selectedCommand.description}
                  </p>
                </div>
                {selectedCommand.active ? (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Check className="size-3.5" /> Current selection
                  </div>
                ) : null}
                <div className="mt-auto flex flex-col gap-2">
                  <Button
                    size="sm"
                    className="w-full justify-between"
                    onClick={() => execute(selectedCommand)}
                  >
                    Run command <ArrowRight data-icon="inline-end" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full justify-between"
                    onClick={() => togglePin(selectedCommand.id)}
                  >
                    {selectedPinned ? "Remove from pinned" : "Pin this command"}
                    {selectedPinned ? (
                      <PinOff data-icon="inline-end" />
                    ) : (
                      <Pin data-icon="inline-end" />
                    )}
                  </Button>
                </div>
              </>
            ) : (
              <div className="flex flex-col items-center gap-2 py-10 text-center text-xs text-muted-foreground">
                <Keyboard className="size-6" />
                Search to find a command.
              </div>
            )}
          </aside>
        </div>

        <Separator />
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1">
            <Kbd>
              <ArrowUp />
            </Kbd>
            <Kbd>
              <ArrowDown />
            </Kbd>{" "}
            navigate
          </span>
          <span className="flex items-center gap-1">
            <Kbd>
              <CornerDownLeft />
            </Kbd>{" "}
            run
          </span>
          <span className="hidden items-center gap-1 sm:flex">
            <Kbd>Alt</Kbd>
            <Kbd>P</Kbd> pin
          </span>
          <span className="ml-auto truncate">
            Runtime · {phaseLabel(runtimePhase)}
          </span>
        </div>
      </Command>
    </CommandDialog>
  )
}
