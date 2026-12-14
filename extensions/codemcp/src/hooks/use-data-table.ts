import {
  type ColumnFiltersState,
  functionalUpdate,
  type PaginationState,
  type RowData,
  type SortingState,
  type TableOptions,
  type TableState,
  type Updater,
  useTable,
} from "@tanstack/react-table";
import type { inferParserType, ParserMap } from "nuqs";
import * as React from "react";

import type { ColumnFilterItem, JoinOperator } from "@/lib/data-table-types";

import {
  applyColumnConfig,
  createConfigFromInputKey,
  type DataTableConfigInput,
  getConfigInputKey,
  getIsDataTableConfig,
} from "@/lib/data-table-config";
import {
  type DataTableFeatures,
  dataTableFeatures,
} from "@/lib/data-table-features";
import {
  getColumnFilters,
  getColumnFiltersKey,
  sortColumnFiltersByIds,
} from "@/lib/data-table-parsers";
import { asFilterItems, getActiveFilters } from "@/lib/data-table-utils";

// State boundary: the table state (page, page size, sort, search, filters) lives in memory in this hook, not in the URL.
// The original hook stored it with nuqs in window.location.search. A VS Code Webview is not a page with a URL of its own: the
// address belongs to the host's frame (and is restored by the host), search words would end up in history and in the URL,
// and two tables on one page would share one query string. The nuqs parsers (pure, from nuqs/server) are kept only to give
// every key its default and type. The decision is repeated in webview/control-center/tables/grid-block.tsx.

interface FiltersDraft {
  filters: ColumnFiltersState;
  storedFiltersKey: string;
}

type Patch<TParsers extends ParserMap> = {
  [K in keyof TParsers]?: inferParserType<TParsers[K]> | null;
};

/** The shape of nuqs' useQueryStates, kept in memory: a null (or missing) value is the parser's default. */
function useMemoryStates<TParsers extends ParserMap>(parsers: TParsers) {
  const [stored, setStored] = React.useState<Record<string, unknown>>({});
  const values = React.useMemo(() => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(parsers)) {
      const parser = parsers[key] as { defaultValue?: unknown };
      out[key] = Object.hasOwn(stored, key) ? stored[key] : (parser.defaultValue ?? null);
    }
    return out as { [K in keyof TParsers]: inferParserType<TParsers[K]> };
  }, [parsers, stored]);
  const set = React.useCallback((patch: Patch<TParsers>) => {
    setStored((prev) => {
      const next = { ...prev };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined) delete next[key];
        else next[key] = value;
      }
      return next;
    });
  }, []);
  return [values, set] as const;
}

type InitialTableState = Partial<TableState<DataTableFeatures>>;

type UseDataTableProps<TData extends RowData> = Omit<
  TableOptions<DataTableFeatures, TData>,
  | "state"
  | "onPaginationChange"
  | "onSortingChange"
  | "onColumnFiltersChange"
  | "onGlobalFilterChange"
  | "onJoinOperatorChange"
  | "pageCount"
  | "features"
  | "initialState"
  | "enableGlobalFilter"
  | "pageSizeOptions"
  | "manualFiltering"
  | "manualPagination"
  | "autoResetPageIndex"
  | "manualSorting"
> & {
    config?: DataTableConfigInput;
    initialState?: Omit<
      InitialTableState,
      | "columnFilters"
      | "globalFilter"
      | "sorting"
      | "pagination"
      | "joinOperator"
    >;
  };

function useDataTable<TData extends RowData>({
  config: configProp,
  columns,
  initialState,
  ...props
}: UseDataTableProps<TData>) {
  const builtConfig = getIsDataTableConfig(configProp) ? configProp : undefined;
  const configInputKey = builtConfig
    ? ""
    : getConfigInputKey(columns, configProp);
  const config = React.useMemo(
    () => builtConfig ?? createConfigFromInputKey(configInputKey),
    [builtConfig, configInputKey],
  );
  const { enableGlobalFilter, pageSizeOptions, filterVariants } = config;

  const [initialTableState] = React.useState<InitialTableState>(() => ({
    ...initialState,
    sorting: config.defaultSorting,
    pagination: { pageIndex: 0, pageSize: config.defaultPageSize },
    joinOperator: config.defaultJoinOperator,
  }));

  const tableColumns = React.useMemo(
    () =>
      builtConfig
        ? columns.map((column) =>
            applyColumnConfig(column, builtConfig.columns),
          )
        : columns,
    [columns, builtConfig],
  );



  const filterableIds = React.useMemo(
    () => Object.keys(filterVariants),
    [filterVariants],
  );

  const [
    { page, perPage, sort: sorting, joinOperator, search },
    setQueryState,
  ] = useMemoryStates(config.stateParsers);
  const [filterParams, setFilterParams] = useMemoryStates(config.filterParsers);
  const [filterOrder, setFilterOrder] = React.useState<string[]>([]);

  const shownPage = page;

  const pagination = React.useMemo<PaginationState>(
    () => ({ pageIndex: shownPage - 1, pageSize: perPage }),
    [shownPage, perPage],
  );

  const getNextPagination = useChainedUpdate(pagination);

  function onPaginationChange(updater: Updater<PaginationState>) {
    const next = getNextPagination(updater);
    if (next.pageIndex !== pagination.pageIndex) {
      setQueryState({ page: next.pageIndex + 1 });
    }
    if (next.pageSize !== pagination.pageSize) {
      setQueryState({ perPage: next.pageSize });
    }
  }

  const getNextSorting = useChainedUpdate(sorting);

  function onSortingChange(updater: Updater<SortingState>) {
    const next = getNextSorting(updater);
    if (JSON.stringify(next) === JSON.stringify(sorting)) return;
    setQueryState({ sort: next, page: null });
  }

  const getNextJoinOperator = useChainedUpdate(joinOperator);

  function onJoinOperatorChange(updater: Updater<JoinOperator>) {
    const next = getNextJoinOperator(updater);
    if (next === joinOperator) return;
    setQueryState({ joinOperator: next, page: null });
  }

  const globalFilter = enableGlobalFilter ? search : "";
  const getNextGlobalFilter = useChainedUpdate<unknown>(globalFilter);

  function onGlobalFilterChange(updater: Updater<unknown>) {
    if (!enableGlobalFilter) return;
    const value = getGlobalFilterValue(getNextGlobalFilter(updater));
    if (value === search) return;
    setQueryState({ search: value, page: null });
  }

  const storedFilters = React.useMemo(
    () =>
      sortColumnFiltersByIds(
        getColumnFilters(filterableIds, filterParams),
        filterOrder,
      ),
    [filterableIds, filterParams, filterOrder],
  );
  const storedFiltersKey = getColumnFiltersKey(storedFilters);

  const [filtersDraft, setFiltersDraft] = React.useState<FiltersDraft | null>(
    null,
  );
  const columnFilters =
    filtersDraft?.storedFiltersKey === storedFiltersKey
      ? filtersDraft.filters
      : storedFilters;

  const getNextColumnFilters = useChainedUpdate(columnFilters);

  function onColumnFiltersChange(updater: Updater<ColumnFiltersState>) {
    const filters = getNextColumnFilters(updater);
    const activeFilters = getActiveFilters(asFilterItems(filters)).filter(
      (filter) => Object.hasOwn(filterVariants, filter.id),
    );
    const nextStoredFiltersKey = getColumnFiltersKey(activeFilters);

    setFiltersDraft({ filters, storedFiltersKey: nextStoredFiltersKey });
    if (
      nextStoredFiltersKey === storedFiltersKey &&
      getFilterColumnOrder(activeFilters) === getFilterColumnOrder(storedFilters)
    ) {
      return;
    }

    const params: Record<string, ColumnFilterItem[] | null> = {};
    for (const filter of activeFilters) {
      params[filter.id] = [...(params[filter.id] ?? []), filter];
    }
    for (const id of filterableIds) params[id] ??= null;

    setFilterOrder([...new Set(activeFilters.map((filter) => filter.id))]);
    setFilterParams(params);
    setQueryState({ page: null });
  }

  const table = useTable(
    {
      ...props,
      features: dataTableFeatures,
      columns: tableColumns,
      enableGlobalFilter,
      pageSizeOptions,
      initialState: initialTableState,
      state: {
        pagination,
        sorting,
        columnFilters,
        joinOperator,
        globalFilter,
      },
      onPaginationChange,
      onSortingChange,
      onColumnFiltersChange,
      onJoinOperatorChange,
      onGlobalFilterChange,
      autoResetPageIndex: false,
    },
    selectTableState,
  );

  return { table };
}

function getFilterColumnOrder(filters: ColumnFilterItem[]) {
  return JSON.stringify([...new Set(filters.map((filter) => filter.id))]);
}

function getGlobalFilterValue(value: unknown) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function selectTableState(state: TableState<DataTableFeatures>) {
  return {
    columnFilters: state.columnFilters,
    globalFilter: state.globalFilter,
    joinOperator: state.joinOperator,
    pagination: state.pagination,
    sorting: state.sorting,
  };
}

function useChainedUpdate<TValue>(value: TValue) {
  const pendingRef = React.useRef<{ base: TValue; next: TValue } | null>(null);

  return (updater: Updater<TValue>) => {
    const pending = pendingRef.current;
    const next = functionalUpdate(
      updater,
      pending?.base === value ? pending.next : value,
    );
    pendingRef.current = { base: value, next };
    return next;
  };
}

export { useDataTable, type UseDataTableProps };
