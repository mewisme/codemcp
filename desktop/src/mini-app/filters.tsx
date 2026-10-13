import { ListFilterIcon, SearchIcon } from "lucide-react"
import type { Dispatch, FormEvent, SetStateAction } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

import { searchPlaceholder } from "./selectors"
import type { MiniAppFeed } from "./stream"
import type { FilterMode } from "./types"

export function MiniAppFilters({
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
}: {
  submitFilters: (event: FormEvent) => void
  activeFeed: MiniAppFeed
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
}) {
  return (
    <form
      onSubmit={submitFilters}
      className="mt-3 rounded-xl border bg-card p-2.5 shadow-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={searchPlaceholder(activeFeed)}
            className="pl-8"
          />
        </div>
        {query || filter !== "all" || scope !== "all" ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setQuery("")
              setFilter("all")
              setScope("all")
            }}
          >
            Reset
          </Button>
        ) : null}
      </div>
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
        {isMobile ? (
          <Button
            type="button"
            size="sm"
            variant={activeFilterCount ? "secondary" : "outline"}
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((value) => !value)}
          >
            <ListFilterIcon />
            Filters
            {activeFilterCount ? (
              <Badge variant="outline">{activeFilterCount}</Badge>
            ) : null}
          </Button>
        ) : null}
        {isMobile && !filtersOpen && activeFilterSummary ? (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {activeFilterSummary}
          </span>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {count} visible
        </span>
      </div>
      {!isMobile || filtersOpen ? (
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
          <Select
            value={filter}
            onValueChange={(value) => setFilter(value as FilterMode)}
          >
            <SelectTrigger
              aria-label="Activity state"
              size="sm"
              className="min-w-0 flex-1 sm:max-w-[10rem]"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All states</SelectItem>
              {activeFeed !== "runtime" ? (
                <SelectItem value="running">Running</SelectItem>
              ) : null}
              {activeFeed === "runtime" ? (
                <SelectItem value="warn">Warnings</SelectItem>
              ) : null}
              <SelectItem value="success">
                {activeFeed === "runtime" ? "Info" : "Success"}
              </SelectItem>
              <SelectItem value="error">Errors</SelectItem>
              {activeFeed !== "runtime" ? (
                <SelectItem value="cancelled">Cancelled</SelectItem>
              ) : null}
            </SelectContent>
          </Select>
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger
              aria-label="Activity workspace"
              size="sm"
              className="min-w-0 flex-1 sm:max-w-[13rem]"
            >
              <SelectValue placeholder="All workspaces" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All workspaces</SelectItem>
              {scopes.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </form>
  )
}
