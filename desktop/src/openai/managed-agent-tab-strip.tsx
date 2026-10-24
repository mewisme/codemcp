import { Bot, ChevronDown, X } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { semanticStatusTone } from "@/components/display/semantic-status"
import { statusToneColorClasses } from "@/components/display/status-badge-tone"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

import type { ChildTab } from "./openai-projection"
import { isClosableAgent } from "./use-openai-agents"

const MIN_TAB_WIDTH = 28
const MAX_TAB_WIDTH = 192
const OVERFLOW_WIDTH = 30
const unreadTopAccentClasses =
  "before:pointer-events-none before:absolute before:inset-x-1 before:top-0 before:h-0.5 before:rounded-full before:bg-primary"

export function managedAgentTabLayout(
  count: number,
  activeIndex: number,
  width: number | null
) {
  if (width === null || count === 0) {
    return {
      indices: Array.from({ length: count }, (_, index) => index),
      activeWidth: null,
      inactiveWidth: null,
      overflow: false,
    }
  }
  const overflow = count * MIN_TAB_WIDTH > width
  const available = Math.max(0, width - (overflow ? OVERFLOW_WIDTH : 0))
  const capacity = overflow
    ? Math.max(1, Math.floor(available / MIN_TAB_WIDTH))
    : count
  const active = Math.max(0, Math.min(activeIndex, count - 1))
  const start = Math.max(0, Math.min(active - capacity + 1, count - capacity))
  const indices = Array.from({ length: capacity }, (_, index) => start + index)
  const activeWidth = Math.max(
    MIN_TAB_WIDTH,
    Math.min(MAX_TAB_WIDTH, available - MIN_TAB_WIDTH * (capacity - 1))
  )
  return {
    indices,
    activeWidth,
    inactiveWidth:
      capacity > 1 ? (available - activeWidth) / (capacity - 1) : null,
    overflow,
  }
}

type Props = {
  children: ChildTab[]
  current?: ChildTab
  unreadIds: string[]
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onContextSelect: (id: string) => void
  onMenuOpenChange?: (open: boolean) => void
}

export function ManagedAgentTabStrip({
  children,
  current,
  unreadIds,
  onSelect,
  onClose,
  onContextSelect,
  onMenuOpenChange,
}: Props) {
  const stripRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)

  useLayoutEffect(() => {
    const element = stripRef.current
    if (!element) return
    const measure = () => {
      const next = element.getBoundingClientRect().width || element.clientWidth
      if (next > 0) setWidth(next)
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const activeIndex = children.findIndex(
    ({ agent }) => agent.id === current?.agent.id
  )
  const layout = managedAgentTabLayout(children.length, activeIndex, width)
  const visibleIndices = new Set(layout.indices)
  const hiddenTabs = children.filter((_, index) => !visibleIndices.has(index))
  const hiddenUnread = hiddenTabs.some(({ agent }) =>
    unreadIds.includes(agent.id)
  )

  useEffect(() => {
    if (!layout.overflow) onMenuOpenChange?.(false)
    return () => onMenuOpenChange?.(false)
  }, [layout.overflow, onMenuOpenChange])

  return (
    <div
      ref={stripRef}
      className="flex w-full min-w-0 items-center"
      data-slot="managed-agent-tab-strip"
    >
      <TooltipProvider delayDuration={350}>
        <Tabs
          value={current?.agent.id ?? ""}
          onValueChange={onSelect}
          className="min-w-0 flex-1 gap-0"
        >
          <TabsList
            variant="line"
            className="flex w-full min-w-0 justify-start gap-0 overflow-hidden p-0"
          >
            {layout.indices.map((index) => {
              const { agent } = children[index]
              const isActive = agent.id === current?.agent.id
              const tabWidth = isActive
                ? layout.activeWidth
                : layout.inactiveWidth
              const compact = tabWidth !== null && tabWidth < 82
              const semanticTone = semanticStatusTone(agent.state)
              const tone =
                semanticTone === "danger"
                  ? "error"
                  : semanticTone === "warning"
                    ? "warn"
                    : semanticTone
              const color = statusToneColorClasses[tone].text
              const label = agent.title?.trim() || agent.id.slice(-6)
              const unread = !isActive && unreadIds.includes(agent.id)
              const closable = isClosableAgent(agent.state)
              return (
                <div
                  key={agent.id}
                  className="group/agent-tab relative flex min-w-0 shrink-0 items-center"
                  style={{
                    width: tabWidth === null ? undefined : `${tabWidth}px`,
                    flex: tabWidth === null ? "1 1 0%" : "0 0 auto",
                    maxWidth: `${MAX_TAB_WIDTH}px`,
                  }}
                >
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <TabsTrigger
                        value={agent.id}
                        data-slot="tabs-trigger"
                        data-state={isActive ? "active" : "inactive"}
                        aria-label={`${label}${unread ? " (new updates)" : ""}`}
                        data-unread={unread || undefined}
                        className={cn(
                          "h-8 w-full min-w-0 justify-start gap-1 rounded-t-md rounded-b-none after:bottom-0! focus-visible:z-10",
                          compact ? "px-1" : "px-1.5",
                          unread && unreadTopAccentClasses
                        )}
                        onContextMenu={() => onContextSelect(agent.id)}
                        onClick={() => onSelect(agent.id)}
                      >
                        <span
                          data-slot="managed-agent-icon"
                          className="inline-flex size-5 shrink-0 items-center justify-center"
                        >
                          <Bot
                            data-icon="inline-start"
                            className={cn("size-4 shrink-0", color)}
                          />
                        </span>
                        <span
                          className={cn(
                            "min-w-0 truncate",
                            compact && "sr-only"
                          )}
                        >
                          {label}
                        </span>
                      </TabsTrigger>
                    </TooltipTrigger>
                    <TooltipContent
                      side="top"
                      sideOffset={6}
                      className="max-w-72 flex-col items-start gap-0.5 break-words"
                    >
                      <span className="min-w-0 max-w-full break-words font-medium">
                        {agent.title?.trim() || agent.id}
                      </span>
                      <span className="opacity-75">Status: {agent.state}</span>
                    </TooltipContent>
                  </Tooltip>
                  {closable && !compact && (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Close agent ${agent.id}`}
                      className="absolute right-0.5 size-5 bg-background/80 opacity-0 group-hover/agent-tab:opacity-100 group-focus-within/agent-tab:opacity-100 focus-visible:opacity-100"
                      onClick={() => onClose(agent.id)}
                    >
                      <X />
                    </Button>
                  )}
                </div>
              )
            })}
          </TabsList>
        </Tabs>
      </TooltipProvider>
      {layout.overflow && (
        <DropdownMenu onOpenChange={onMenuOpenChange}>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Show ${hiddenTabs.length} more agent tabs${hiddenUnread ? " (new updates)" : ""}`}
              data-unread={hiddenUnread || undefined}
              className={cn(
                "relative shrink-0",
                hiddenUnread && unreadTopAccentClasses
              )}
            >
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-72">
            {hiddenTabs.map(({ agent }) => {
              const semanticTone = semanticStatusTone(agent.state)
              const unread = unreadIds.includes(agent.id)
              const tone =
                semanticTone === "danger"
                  ? "error"
                  : semanticTone === "warning"
                    ? "warn"
                    : semanticTone
              return (
                <DropdownMenuItem
                  key={agent.id}
                  onSelect={() => onSelect(agent.id)}
                  data-unread={unread || undefined}
                  className={cn(
                    "relative",
                    unread && unreadTopAccentClasses
                  )}
                >
                  <span
                    data-slot="managed-agent-icon"
                    className="inline-flex size-5 shrink-0 items-center justify-center"
                  >
                    <Bot
                      className={cn(
                        "size-4",
                        statusToneColorClasses[tone].text
                      )}
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {agent.title?.trim() || agent.id.slice(-6)}
                  </span>
                  {unread && <span className="sr-only">New updates</span>}
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
