import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { OperatorTablePagination } from "./operator-data-table"
import { OperatorDataTable } from "./operator-data-table"

type RecordRow = { id: string; title: string; count: number }
const records: RecordRow[] = [
  { id: "second", title: "Zulu", count: 12 },
  { id: "first", title: "Alpha", count: 2 },
]
const columns = [
  {
    id: "title",
    header: "Title",
    cell: (row: RecordRow) => row.title,
    sortValue: (row: RecordRow) => row.title,
  },
  {
    id: "count",
    header: "Count",
    cell: (row: RecordRow) => row.count,
    sortValue: (row: RecordRow) => row.count,
  },
]

describe("OperatorDataTable", () => {
  const pagination = (overrides: Partial<OperatorTablePagination> = {}): OperatorTablePagination => ({
    mode: "pages", onModeChange: vi.fn(), pageSize: 25, onPageSizeChange: vi.fn(),
    page: 1, onPageChange: vi.fn(), totalLoaded: 30, hasMore: false,
    loading: false, onLoadMore: vi.fn(), ...overrides,
  })
  const manyRecords = Array.from({ length: 30 }, (_, index) => ({ id: String(index), title: `Title ${index}`, count: index }))
  const table = (rows: RecordRow[], paging: OperatorTablePagination) => (
    <OperatorDataTable rows={rows} columns={columns} getRowId={(row) => row.id} ariaLabel="Paged records" pagination={paging} />
  )

  it("slices sorted rows in pages and navigates loaded pages", () => {
    const paging = pagination({ page: 2 })
    const { rerender } = render(table(manyRecords, paging))
    expect(screen.getAllByRole("row")).toHaveLength(6)
    expect(screen.getByText("Title 25")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Previous" }))
    expect(paging.onPageChange).toHaveBeenCalledWith(1)
    const firstPage = pagination({ page: 1 })
    rerender(table(manyRecords, firstPage))
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    expect(firstPage.onPageChange).toHaveBeenCalledWith(2)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Count" }))
    expect(screen.getByText("Title 0")).toBeInTheDocument()
    expect(screen.queryByText("Title 25")).not.toBeInTheDocument()
  })

  it("requests next unloaded page once and navigates after records arrive", () => {
    const paging = pagination({ totalLoaded: 25, hasMore: true })
    const { rerender } = render(table(manyRecords.slice(0, 25), paging))
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    expect(paging.onLoadMore).toHaveBeenCalledTimes(1)
    rerender(table(manyRecords, { ...paging, totalLoaded: 30, hasMore: false }))
    expect(paging.onPageChange).toHaveBeenCalledWith(2)
  })

  it("supports mode changes, explicit load and guarded near-bottom scroll", () => {
    const paging = pagination({ mode: "infinite", totalLoaded: 2, hasMore: true })
    const { container, rerender } = render(table(records, paging))
    const scroll = container.querySelector("[data-operator-table-scroll] [data-slot='scroll-area-viewport']")!
    fireEvent.scroll(scroll)
    expect(paging.onLoadMore).not.toHaveBeenCalled()
    Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 300 }, clientHeight: { configurable: true, value: 200 }, scrollTop: { configurable: true, value: 60 } })
    fireEvent.scroll(scroll)
    fireEvent.scroll(scroll)
    expect(paging.onLoadMore).toHaveBeenCalledTimes(1)
    rerender(table(records, { ...paging, loading: true }))
    expect(screen.getByRole("button", { name: "Loading…" })).toBeDisabled()
    rerender(table(records, { ...paging, loading: false, totalLoaded: 3 }))
    fireEvent.click(screen.getByRole("button", { name: "Load older" }))
    expect(paging.onLoadMore).toHaveBeenCalledTimes(2)
  })
  it("follows the outer ScrollArea viewport used by Activity panels", () => {
    const paging = pagination({ mode: "infinite", totalLoaded: 2, hasMore: true })
    const { container } = render(
      <div data-slot="scroll-area-viewport">
        {table(records, paging)}
      </div>
    )
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]')!
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, value: 500 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 180 },
    })
    fireEvent.scroll(viewport)
    expect(paging.onLoadMore).toHaveBeenCalledTimes(1)
  })
  it("offers controlled pagination mode and page-size selectors", () => {
    const paging = pagination()
    render(table(records, paging))
    expect(screen.getByRole("combobox", { name: "Pagination mode" })).toHaveTextContent("Pages")
    expect(screen.getByRole("combobox", { name: "Rows per page" })).toHaveTextContent("25")
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled()
  })
  it("preserves loaded order until a header is sorted, then sorts by typed values", () => {
    render(
      <OperatorDataTable
        rows={records}
        columns={columns}
        getRowId={(row) => row.id}
        ariaLabel="Test records"
      />
    )
    const rows = () => within(screen.getByRole("table", { name: "Test records" })).getAllByRole("row").slice(1)
    expect(rows()[0]).toHaveTextContent("Zulu")
    fireEvent.click(screen.getByRole("button", { name: "Sort by Count" }))
    expect(rows()[0]).toHaveTextContent("Alpha")
    fireEvent.click(screen.getByRole("button", { name: "Sort by Count" }))
    expect(rows()[0]).toHaveTextContent("Zulu")
    fireEvent.click(screen.getByRole("button", { name: "Sort by Count" }))
    expect(rows()[0]).toHaveTextContent("Zulu")
  })

  it("opens a selected record through mouse and keyboard without selecting action buttons", () => {
    const select = vi.fn()
    render(
      <OperatorDataTable
        rows={records}
        columns={[
          columns[0],
          {
            id: "action",
            header: "Action",
            cell: () => <button type="button">Revoke</button>,
          },
        ]}
        getRowId={(row) => row.id}
        ariaLabel="Selectable records"
        selectedId="first"
        onRowClick={select}
      />
    )
    const row = screen.getByText("Zulu").closest("tr")!
    fireEvent.click(row)
    expect(select).toHaveBeenCalledWith(records[0])
    fireEvent.keyDown(row, { key: "Enter" })
    expect(select).toHaveBeenCalledTimes(2)
    fireEvent.click(within(row).getByRole("button", { name: "Revoke" }))
    expect(select).toHaveBeenCalledTimes(2)
    expect(screen.getByText("Alpha").closest("tr")).toHaveAttribute("data-state", "selected")
  })
})
