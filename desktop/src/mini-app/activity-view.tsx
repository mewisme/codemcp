import {
  CirclePauseIcon,
  CirclePlayIcon,
  RefreshCwIcon,
  Settings2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import type { Dispatch, FormEvent, RefObject, SetStateAction } from "react"

import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type {
  ExecutionFeedEvent,
  ExecutionInfo,
  LogEvent,
} from "@/lib/api-types"
import { cn } from "@/lib/utils"

import { DetailBody } from "./details"
import { MiniAppFilters } from "./filters"
import {
  ActivityEmptyState,
  ConnectionBadge,
  ExecutionRow,
  LoadingRows,
  RuntimeRow,
  ToolRow,
} from "./rows"
import {
  detailDescription,
  detailTitle,
  resolveSelected,
  runtimeKey,
} from "./selectors"
import { MiniAppSettings } from "./settings"
import type { MiniAppFeed, StreamState, ToolRecord } from "./stream"
import { type MiniAppPreferences, telegramNativeControls } from "./telegram"
import type { FilterMode, SelectedItem } from "./types"

export interface MiniAppActivityViewProps {
  listTopRef: RefObject<HTMLDivElement | null>
  connection: StreamState
  paused: boolean
  nativeControls: ReturnType<typeof telegramNativeControls>
  mainAction: () => void
  requestClearView: () => void
  settingsOpen: boolean
  setSettingsOpen: Dispatch<SetStateAction<boolean>>
  streamError: string
  reconnect: () => void
  activeFeed: MiniAppFeed
  changeFeed: (feed: MiniAppFeed) => void
  submitFilters: (event: FormEvent) => void
  query: string
  setQuery: Dispatch<SetStateAction<string>>
  filter: FilterMode
  setFilter: Dispatch<SetStateAction<FilterMode>>
  scope: string
  setScope: Dispatch<SetStateAction<string>>
  isMobile: boolean
  filtersOpen: boolean
  setFiltersOpen: Dispatch<SetStateAction<boolean>>
  activeFilterCount: number
  activeFilterSummary: string
  count: number
  scopes: string[]
  preferences: MiniAppPreferences
  setPreferences: Dispatch<SetStateAction<MiniAppPreferences>>
  filteredRuntime: LogEvent[]
  filteredExecutions: ExecutionInfo[]
  filteredTools: ToolRecord[]
  selected: SelectedItem | null
  setSelected: Dispatch<SetStateAction<SelectedItem | null>>
  openDetail: (item: SelectedItem) => void
  availableCount: number
  hasFilterInput: boolean
  clearCursor: Record<MiniAppFeed, number>
  selectedDetail: ReturnType<typeof resolveSelected> | null
  executionEvents: ExecutionFeedEvent[]
}
export function MiniAppActivityView({
  listTopRef,
  connection,
  paused,
  nativeControls,
  mainAction,
  requestClearView,
  settingsOpen,
  setSettingsOpen,
  streamError,
  reconnect,
  activeFeed,
  changeFeed,
  submitFilters,
  query,
  setQuery,
  filter,
  setFilter,
  scope,
  setScope,
  isMobile,
  filtersOpen,
  setFiltersOpen,
  activeFilterCount,
  activeFilterSummary,
  count,
  scopes,
  preferences,
  setPreferences,
  filteredRuntime,
  filteredExecutions,
  filteredTools,
  selected,
  setSelected,
  openDetail,
  availableCount,
  hasFilterInput,
  clearCursor,
  selectedDetail,
  executionEvents,
}: MiniAppActivityViewProps) {
  return (
    <main
      className="mx-auto min-h-[var(--tg-viewport-stable-height,100dvh)] w-full max-w-6xl bg-background text-foreground"
      style={{
        paddingTop: "max(12px, var(--tg-content-safe-area-inset-top, 0px))",
        paddingRight: "max(12px, var(--tg-content-safe-area-inset-right, 0px))",
        paddingBottom:
          "max(24px, var(--tg-content-safe-area-inset-bottom, 0px))",
        paddingLeft: "max(12px, var(--tg-content-safe-area-inset-left, 0px))",
      }}
    >
      <div ref={listTopRef} />
      <header className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight">Activity</h1>
            <ConnectionBadge state={connection} paused={paused} />
          </div>
          <p className="mt-0.5 text-xs break-words text-muted-foreground">
            CodeMCP Mini App · live read-only activity
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!nativeControls.mainButton ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={
                connection === "live"
                  ? paused
                    ? "Back to live"
                    : "Pause live"
                  : "Reconnect"
              }
              onClick={mainAction}
              disabled={connection === "suspended"}
            >
              {connection === "live" ? (
                paused ? (
                  <CirclePlayIcon />
                ) : (
                  <CirclePauseIcon />
                )
              ) : (
                <RefreshCwIcon
                  className={cn(
                    connection === "reconnecting" && "animate-spin"
                  )}
                />
              )}
            </Button>
          ) : null}
          {!nativeControls.secondaryButton ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Clear view"
              onClick={requestClearView}
            >
              <Trash2Icon />
            </Button>
          ) : null}
          {!nativeControls.settingsButton ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Settings"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings2Icon />
            </Button>
          ) : null}
        </div>
      </header>

      {streamError ? (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <span>{streamError}</span>
          {!nativeControls.mainButton ? (
            <Button size="xs" variant="outline" onClick={reconnect}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      <Tabs
        value={activeFeed}
        onValueChange={(value) => changeFeed(value as MiniAppFeed)}
        className="gap-3"
      >
        <TabsList className="justify-start">
          <TabsTrigger className="flex-none px-3" value="runtime">
            Runtime
          </TabsTrigger>
          <TabsTrigger className="flex-none px-3" value="executions">
            Commands
          </TabsTrigger>
          <TabsTrigger className="flex-none px-3" value="tools">
            Tool calls
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <MiniAppFilters
        {...{
          submitFilters,
          activeFeed,
          query,
          setQuery,
          filter,
          setFilter,
          scope,
          setScope,
          isMobile,
          filtersOpen,
          setFiltersOpen,
          activeFilterCount,
          activeFilterSummary,
          count,
          scopes,
        }}
      />

      <div
        className={cn(
          "mt-3 grid min-w-0 gap-3",
          selected &&
            !isMobile &&
            "md:grid-cols-[minmax(0,1.35fr)_minmax(22rem,0.85fr)]"
        )}
      >
        <section
          className={cn(
            "min-w-0 overflow-hidden rounded-xl border bg-card",
            preferences.density === "compact" && "text-[13px]"
          )}
        >
          {(connection === "connecting" || connection === "reconnecting") &&
          count === 0 &&
          availableCount === 0 ? (
            <LoadingRows />
          ) : null}
          {activeFeed === "runtime" &&
            filteredRuntime.map((event) => (
              <RuntimeRow
                key={runtimeKey(event)}
                event={event}
                compact={preferences.density === "compact"}
                selected={
                  selected?.feed === "runtime" &&
                  selected.key === runtimeKey(event)
                }
                onClick={() =>
                  openDetail({ feed: "runtime", key: runtimeKey(event) })
                }
              />
            ))}
          {activeFeed === "executions" &&
            filteredExecutions.map((execution) => (
              <ExecutionRow
                key={execution.id}
                execution={execution}
                compact={preferences.density === "compact"}
                selected={
                  selected?.feed === "executions" &&
                  selected.key === execution.id
                }
                onClick={() =>
                  openDetail({ feed: "executions", key: execution.id })
                }
              />
            ))}
          {activeFeed === "tools" &&
            filteredTools.map((record) => (
              <ToolRow
                key={record.call_id}
                record={record}
                compact={preferences.density === "compact"}
                selected={
                  selected?.feed === "tools" && selected.key === record.call_id
                }
                onClick={() =>
                  openDetail({ feed: "tools", key: record.call_id })
                }
              />
            ))}
          {connection !== "connecting" &&
          connection !== "reconnecting" &&
          count === 0 ? (
            <ActivityEmptyState
              connection={connection}
              hasFilterInput={hasFilterInput}
              locallyCleared={
                clearCursor[activeFeed] > 0 && availableCount === 0
              }
              streamError={streamError}
              availableCount={availableCount}
            />
          ) : null}
        </section>

        {selected && !isMobile ? (
          <aside className="sticky top-3 hidden h-[calc(var(--tg-viewport-stable-height,100dvh)-16rem)] min-h-0 min-w-0 self-start overflow-hidden rounded-xl border bg-card md:flex md:flex-col">
            <div className="flex min-w-0 items-start gap-3 border-b px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold break-words">
                  {detailTitle(selectedDetail, selected)}
                </div>
                {detailDescription(selectedDetail, selected) ? (
                  <div className="mt-0.5 text-xs break-words text-muted-foreground">
                    {detailDescription(selectedDetail, selected)}
                  </div>
                ) : null}
              </div>
              {!nativeControls.backButton ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Close detail"
                  onClick={() => setSelected(null)}
                >
                  <XIcon />
                </Button>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 p-3">
              <DetailBody
                key={selected.key}
                selected={selected}
                detail={selectedDetail}
                executionEvents={executionEvents}
                fill
              />
            </div>
          </aside>
        ) : null}
      </div>

      <MiniAppSettings
        {...{
          settingsOpen,
          setSettingsOpen,
          nativeControls,
          preferences,
          setPreferences,
        }}
      />
    </main>
  )
}
