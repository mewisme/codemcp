import { Bot, CircleX, Plus, RefreshCw, Search } from "lucide-react"
import { useState } from "react"

import { StallGuard } from "@/components/display/load-stalled"
import {
  OperatorDataTable,
  type OperatorTableColumn,
} from "@/components/display/operator-data-table"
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
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"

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
  const [spawnOpen, setSpawnOpen] = useState(false)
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
  const columns: OperatorTableColumn<OperatorAgent>[] = [
    {
      id: "state",
      header: "Status",
      width: "9rem",
      sortValue: (agent) => agent.state,
      cell: (agent) => (
        <StateCut state={agent.state}>
          <SemanticStatusBadge status={agent.state} />
        </StateCut>
      ),
    },
    {
      id: "agent",
      header: "Agent",
      width: "19rem",
      sortValue: (agent) => agent.title || agent.id,
      cell: (agent) => (
        <div className="flex min-w-0 flex-col gap-1">
          {agent.title ? (
            <span className="truncate font-medium" title={agent.title}>
              {agent.title}
            </span>
          ) : null}
          <button
            type="button"
            className="w-fit max-w-full truncate text-left font-mono text-muted-foreground hover:text-foreground focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={`Inspect agent ${agent.id}`}
            aria-current={selected?.id === agent.id ? "true" : undefined}
            title={`Inspect agent ${agent.id}`}
            disabled={!active}
            onClick={() => onInspect(agent)}
          >
            {agent.id}
          </button>
          {agent.error ? (
            <span className="truncate text-destructive" title={agent.error}>
              {agent.error}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      id: "backend",
      header: "Backend / model",
      width: "13rem",
      sortValue: (agent) => agent.backend,
      cell: (agent) => (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="truncate" title={agent.backend}>
            {agent.backend || "Unknown backend"}
          </span>
          {agent.model ? (
            <span
              className="truncate text-muted-foreground"
              title={agent.model}
            >
              {agent.model}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      id: "workspace",
      header: "Workspace",
      width: "14rem",
      sortValue: (agent) => agent.workspace_id,
      cell: (agent) => (
        <div className="flex min-w-0 flex-col gap-1 font-mono text-muted-foreground">
          <span className="truncate" title={agent.workspace_id}>
            {agent.workspace_id || "–"}
          </span>
          {agent.parent_id ? (
            <span className="truncate" title={agent.parent_id}>
              Parent: {agent.parent_id}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      id: "activity",
      header: "Activity",
      width: "9rem",
      sortValue: (agent) => agent.turn ?? undefined,
      cell: (agent) => (
        <span className="text-muted-foreground tabular-nums">
          Turn {agent.turn ?? "–"} · Rev {agent.revision ?? "–"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      width: "5rem",
      cell: (agent) =>
        ["working", "queued", "pending", "running"].includes(agent.state) ? (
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
        ) : null,
    },
  ]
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
          open={spawnOpen}
          onOpenChange={setSpawnOpen}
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
        {(loading || externalLoading) && visible.length === 0 ? (
          <StallGuard
            onRetry={onRefresh}
            title="Agents are taking too long to load"
          >
            <Skeleton className="h-28 w-full" />
          </StallGuard>
        ) : visible.length === 0 && !query && stateFilter === "all" ? (
          <Empty className="min-h-56 border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bot />
              </EmptyMedia>
              <EmptyTitle>No agents yet</EmptyTitle>
              <EmptyDescription>
                Spawn a managed agent in a registered workspace to see it here.
              </EmptyDescription>
            </EmptyHeader>
            <Button
              size="sm"
              variant="outline"
              disabled={!active || !runId || !Number.isSafeInteger(generation)}
              onClick={() => setSpawnOpen(true)}
            >
              <Plus data-icon="inline-start" />
              Spawn agent
            </Button>
          </Empty>
        ) : (
          <OperatorDataTable
            rows={visible}
            columns={columns}
            getRowId={(agent) => agent.id}
            selectedId={selected?.id}
            onRowClick={active ? onInspect : undefined}
            ariaLabel="Managed agents"
            emptyMessage={
              query || stateFilter !== "all"
                ? "No agents match these filters."
                : "No managed agents in this workspace."
            }
            dense
          />
        )}
        {!loading &&
        !externalLoading &&
        visible.length === 0 &&
        (query || stateFilter !== "all") ? (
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
      </section>
    </>
  )
}
