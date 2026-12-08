import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopOperationDescriptor } from "@/native/operator"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperationCatalog,
} from "@/native/operator"

import { DesktopOperationBrowser } from "./catalog"

vi.mock("@/native/operator", () => ({
  invokeDesktopRuntimeOperation: vi.fn(),
  readDesktopOperationCatalog: vi.fn(),
}))

function operation(
  id: string,
  category: "read" | "write",
  ready = true
): DesktopOperationDescriptor {
  return {
    id,
    kind: category,
    audience: "desktop",
    risk: category === "read" ? "safe" : "caution",
    confirmation: category === "read" ? "none" : "required",
    readiness: { ready },
    presentation: { title: id, category, input: "json" },
    surface: {},
  }
}

describe("Desktop catalog session boundaries", () => {
  beforeEach(() => {
    vi.mocked(readDesktopOperationCatalog).mockReset()
    vi.mocked(invokeDesktopRuntimeOperation).mockReset()
    vi.mocked(readDesktopOperationCatalog).mockImplementation(
      async (target) => ({
        version: 1,
        offset: 0,
        total: 1,
        operations: [
          operation(
            target === "target_one" ? "tools.read_one" : "tools.read_two",
            "read"
          ),
        ],
      })
    )
  })

  it("keeps operation list and inspector in independently scrollable panes", async () => {
    render(
      <DesktopOperationBrowser
        targetId="target_one"
        connected
        generation={1}
        runId="run_one"
        initialScope="Tools"
      />
    )
    expect(
      await screen.findByRole("row", { name: /tools.read_one/ })
    ).toBeInTheDocument()
    const list = screen.getByRole("table", { name: "Operation catalog" })
    expect(list.closest("[data-operator-data-table]")?.querySelector("[data-operator-table-scroll]")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("row", { name: /tools.read_one/ }))
    const inspector = screen.getByLabelText("Operation inspector")
    expect(inspector.querySelector('[data-slot="scroll-area"]')).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Back to operations" }))
    expect(
      screen.queryByLabelText("Operation inspector")
    ).not.toBeInTheDocument()
    expect(list).toBeInTheDocument()
  })

  it("ignores an operation response from the previous bound run", async () => {
    let resolveOld!: (value: unknown) => void
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve
        })
    )
    const { rerender } = render(
      <DesktopOperationBrowser
        targetId="target_one"
        connected
        generation={1}
        runId="run_one"
        initialScope="Tools"
      />
    )
    fireEvent.click(
      await screen.findByRole("row", { name: /tools.read_one/ })
    )
    fireEvent.click(screen.getByRole("button", { name: "Read" }))
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "tools.read_one",
        {},
        false,
        "target_one",
        1,
        "run_one"
      )
    )
    rerender(
      <DesktopOperationBrowser
        targetId="target_two"
        connected
        generation={2}
        runId="run_two"
        initialScope="Tools"
      />
    )
    expect(
      screen.queryByRole("row", { name: /tools.read_one/ })
    ).not.toBeInTheDocument()
    expect(
      await screen.findByRole("row", { name: /tools.read_two/ })
    ).toBeInTheDocument()
    await act(async () => {
      resolveOld({ secret: "stale-response" })
    })
    expect(screen.queryByText("stale-response")).not.toBeInTheDocument()
  })

  it("does not invoke mutation operations without an explicit confirmation", async () => {
    vi.mocked(readDesktopOperationCatalog).mockResolvedValue({
      version: 1,
      offset: 0,
      total: 1,
      operations: [operation("tools.write_one", "write")],
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValue({ ok: true })
    render(
      <DesktopOperationBrowser
        targetId="target_one"
        connected
        generation={3}
        runId="run_three"
        initialScope="Tools"
      />
    )
    fireEvent.click(
      await screen.findByRole("row", { name: /tools.write_one/ })
    )
    fireEvent.click(screen.getByRole("button", { name: "Review and run" }))
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "tools.write_one",
        {},
        true,
        "target_one",
        3,
        "run_three"
      )
    )
  })

  it("never runs a protected-secret operation from the generic JSON editor", async () => {
    const protectedOperation = operation("tools.protected_secret", "write")
    protectedOperation.presentation = {
      ...protectedOperation.presentation,
      input: "protected-secret",
    }
    vi.mocked(readDesktopOperationCatalog).mockResolvedValue({
      version: 1,
      offset: 0,
      total: 1,
      operations: [protectedOperation],
    })
    render(
      <DesktopOperationBrowser
        targetId="target_one"
        connected
        generation={3}
        runId="run_three"
        initialScope="Tools"
      />
    )
    fireEvent.click(await screen.findByRole("row", { name: /tools.protected_secret/ }))
    expect(screen.getByRole("button", { name: "Review and run" })).toBeDisabled()
    expect(screen.getByLabelText("Operation JSON input")).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Review and run" }))
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })
})
