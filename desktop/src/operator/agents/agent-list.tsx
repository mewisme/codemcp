import { Bot, ChevronRight, CircleX, RefreshCw, Search } from "lucide-react"

import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { StateCut } from "@/components/keyframery/state-cut"
import { ValueCut } from "@/components/keyframery/value-cut"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../../shell/page-header-actions"
import type { OperatorAgent } from "../client"
import type { useAgentFilters } from "./list-state"
import { AgentSpawn } from "./spawn"

export function AgentList({
  selected,
  filters,
  active,
  targetId,
  generation,
  runId,
  workspaceId,
  loading,
  externalLoading,
  onInspect,
  onCancel,
  onRefresh,
  onCreated,
}: {
  selected: OperatorAgent | null
  filters: ReturnType<typeof useAgentFilters>
  active: boolean
  targetId?: string
  generation?: number
  runId?: string
  workspaceId?: string
  loading: boolean
  externalLoading?: boolean
  onInspect: (agent: OperatorAgent) => void
  onCancel: (agent: OperatorAgent) => void
  onRefresh: () => void
  onCreated: () => void
}) {
  const {
    query,
    setQuery,
    stateFilter,
    setStateFilter,
    visibleLimit,
    setVisibleLimit,
    filtered,
    visible,
    scoped,
    states,
    running,
  } = filters
  return (
    <>
      <DesktopPageHeaderActions>
        <Badge variant="secondary" className="hidden sm:inline-flex">
          <ValueCut value={scoped.length} /> total
        </Badge>
        <Badge variant="outline" className="hidden md:inline-flex">
          <ValueCut value={running} /> active
        </Badge>
        <DesktopPageActionTooltip label="Refresh agents">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh agents"
            title="Refresh agents"
            disabled={!active || loading}
            onClick={() => onRefresh()}
          >
            <RefreshCw />
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
        <AgentSpawn
          active={active}
          targetId={targetId}
          generation={generation}
          runId={runId}
          workspaceId={workspaceId}
          onCreated={onCreated}
        />
      </DesktopPageHeaderActions>
      <section
        aria-label="Desktop agents"
        className={
          selected
            ? "hidden h-full min-h-0 min-w-0 flex-col gap-4 @min-[56rem]/panes:flex"
            : "flex h-full min-h-0 min-w-0 flex-col gap-4"
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup data-desktop-surface="glass" className="min-w-48 flex-1">
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Filter agents"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setVisibleLimit(100)
              }}
              placeholder="Search agents, title, model, backend, workspace…"
            />
          </InputGroup>
          <NativeSelect
            data-desktop-surface="glass"
            aria-label="Filter agent state"
            className="min-w-36"
            value={stateFilter}
            onChange={(event) => {
              setStateFilter(event.target.value)
              setVisibleLimit(100)
            }}
          >
            <NativeSelectOption value="all">All states</NativeSelectOption>
            {states.map((state) => (
              <NativeSelectOption key={state} value={state}>
                {state}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <ScrollArea
          data-agent-list-scroll
          className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
        >
          {(loading || externalLoading) && visible.length === 0 ? (
            <Skeleton className="h-28 w-full" />
          ) : null}
          {!loading && !externalLoading && visible.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Bot />
                </EmptyMedia>
                <EmptyTitle>
                  {query || stateFilter !== "all"
                    ? "No agents match these filters."
                    : "No managed agents in this workspace."}
                </EmptyTitle>
                <EmptyDescription>
                  Change the filters or connect a runtime with managed
                  executions.
                </EmptyDescription>
              </EmptyHeader>
              {query || stateFilter !== "all" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setQuery("")
                    setStateFilter("all")
                  }}
                >
                  Clear filters
                </Button>
              ) : null}
            </Empty>
          ) : null}
          <ItemGroup className="min-w-0 gap-1.5">
            {visible.map((agent) => (
              <Item
                key={agent.id}
                role="listitem"
                data-desktop-surface="glass"
                size="sm"
                variant="outline"
                className={cn(
                  "relative min-w-0 flex-nowrap overflow-hidden rounded-lg p-0 transition-colors hover:bg-muted/40",
                  selected?.id === agent.id && "desktop-selected-surface"
                )}
              >
                <button
                  type="button"
                  aria-label={`Inspect agent ${agent.id}`}
                  aria-current={selected?.id === agent.id ? "true" : undefined}
                  className="flex w-full min-w-0 items-start gap-3 p-3 pr-11 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={!active}
                  onClick={() => onInspect(agent)}
                >
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/30">
                    <Bot className="size-4 text-muted-foreground" />
                  </div>
                  <ItemContent className="min-w-0 gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <ItemTitle className="max-w-full min-w-0">
                        {agent.title ? (
                          <span
                            className="block min-w-0 truncate"
                            title={agent.title}
                          >
                            {agent.title}
                          </span>
                        ) : null}
                        <span
                          className="block min-w-0 truncate font-mono text-xs text-muted-foreground"
                          title={agent.id}
                        >
                          {agent.id}
                        </span>
                      </ItemTitle>
                      <StateCut state={agent.state}>
                        <SemanticStatusBadge status={agent.state} />
                      </StateCut>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span className="max-w-full truncate">
                        {agent.backend || "Unknown backend"}
                      </span>
                      {agent.model ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="max-w-full truncate">
                            {agent.model}
                          </span>
                        </>
                      ) : null}
                      {agent.workspace_id ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className="max-w-full truncate font-mono"
                            title={agent.workspace_id}
                          >
                            {agent.workspace_id}
                          </span>
                        </>
                      ) : null}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span>Turn {agent.turn ?? "–"}</span>
                      <span aria-hidden="true">·</span>
                      <span>Revision {agent.revision ?? "–"}</span>
                      {agent.parent_id ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className="max-w-full truncate font-mono"
                            title={agent.parent_id}
                          >
                            Parent: {agent.parent_id}
                          </span>
                        </>
                      ) : null}
                    </div>
                    {agent.error ? (
                      <p
                        className="line-clamp-2 min-w-0 text-xs break-words text-destructive"
                        title={agent.error}
                      >
                        {agent.error}
                      </p>
                    ) : null}
                  </ItemContent>
                  <ChevronRight
                    aria-hidden="true"
                    className="absolute top-4 right-3 size-4 text-muted-foreground"
                  />
                </button>
                {["working", "queued", "pending", "running"].includes(
                  agent.state
                ) ? (
                  <ItemActions className="absolute right-2 bottom-2">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Cancel agent ${agent.id}`}
                      title="Cancel agent"
                      className="text-muted-foreground hover:text-destructive"
                      disabled={!active}
                      onClick={() => onCancel(agent)}
                    >
                      <CircleX />
                    </Button>
                  </ItemActions>
                ) : null}
              </Item>
            ))}
          </ItemGroup>
          {filtered.length > visibleLimit ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setVisibleLimit((value) => Math.min(value + 100, 500))
              }
            >
              Show more agents ({filtered.length - visibleLimit} remaining)
            </Button>
          ) : null}
        </ScrollArea>
      </section>
    </>
  )
}
