import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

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
