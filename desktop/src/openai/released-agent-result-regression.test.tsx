import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopAgentSnapshot } from "@/native/operator"
import { getOperatorAgent } from "@/operator/client"

import { ReleasedAgentInspect } from "./released-agent-inspect"

vi.mock("@/operator/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/operator/client")>()),
  getOperatorAgent: vi.fn(),
}))

const first: DesktopAgentSnapshot = {
  id: "agent_0123456789abcdef",
  workspace_id: "ws_one",
  backend: "chatgpt-web",
  state: "completed",
  turn: 1,
  revision: 4,
  depth: 1,
}

function inspector(
  overrides: Partial<{
    agent: DesktopAgentSnapshot
    targetId: string
    runId: string
    generation: number
    connected: boolean
  }> = {}
) {
  return (
    <ReleasedAgentInspect
      agent={overrides.agent ?? first}
      targetId={overrides.targetId ?? "target_one"}
      generation={overrides.generation ?? 7}
      runId={overrides.runId ?? "run_one"}
      connected={overrides.connected ?? true}
    />
  )
}

function details(
  agent: DesktopAgentSnapshot,
  result: string,
  format = "markdown"
) {
  return {
    id: agent.id,
    workspace_id: agent.workspace_id,
    backend: agent.backend,
    revision: agent.revision,
    result,
    result_format: format,
  }
}

describe("released agent result inspect", () => {
  beforeEach(() => vi.mocked(getOperatorAgent).mockReset())

  it("fetches only for selected released agent with exact target/run/generation", async () => {
    vi.mocked(getOperatorAgent).mockResolvedValue(
      details(first, "# Final result\n\n**GFM**")
    )
    render(inspector())
    expect(screen.getByLabelText("Loading agent result")).toBeInTheDocument()
    expect(
      await screen.findByRole("heading", { name: "Final result" })
    ).toBeInTheDocument()
    expect(screen.getByText("GFM").tagName).toBe("STRONG")
    expect(getOperatorAgent).toHaveBeenCalledTimes(1)
    expect(getOperatorAgent).toHaveBeenCalledWith("target_one", first.id, {
      generation: 7,
      runId: "run_one",
    })
    expect(screen.queryByLabelText("Loading agent result")).toBeNull()
  })

  it("shows legacy plaintext literally without treating Markdown markers as syntax", async () => {
    vi.mocked(getOperatorAgent).mockResolvedValue(
      details(first, "# Not a heading\n**literal**", "")
    )
    render(inspector())
    expect(await screen.findByLabelText("Agent result")).toHaveTextContent(
      "# Not a heading"
    )
    expect(screen.queryByRole("heading", { name: "Not a heading" })).toBeNull()
    expect(screen.getByText(/literal/).tagName).toBe("P")
  })

  it("handles rejected Get and permits bound, explicit Retry without mutating agent", async () => {
    vi.mocked(getOperatorAgent)
      .mockRejectedValueOnce(new Error("Runtime read unavailable"))
      .mockResolvedValueOnce(details(first, "# Recovered"))
    render(inspector())
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Runtime read unavailable"
    )
    fireEvent.click(screen.getByRole("button", { name: "Retry result" }))
    expect(
      await screen.findByRole("heading", { name: "Recovered" })
    ).toBeInTheDocument()
    expect(getOperatorAgent).toHaveBeenCalledTimes(2)
  })

  it("reports an agent already pruned by the backend without offering an ineffective Retry", async () => {
    vi.mocked(getOperatorAgent)
      .mockRejectedValueOnce(
        new Error(
          "Agent result is no longer available in this runtime. Close this tab."
        )
      )
      .mockResolvedValueOnce(details(first, "# Stale recovered"))
    render(inspector())
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Agent result is no longer available"
    )
    expect(screen.queryByRole("button", { name: "Retry result" })).toBeNull()
    expect(getOperatorAgent).toHaveBeenCalledTimes(1)
  })

  it("rejects mismatched agent, workspace, attempts or stale revision", async () => {
    const cases = [
      { id: "agent_other" },
      { workspace_id: "ws_wrong" },
      { backend: "other" },
      { revision: 1 },
      { attempt_generation: 2 },
    ]
    for (const altered of cases) {
      const selected = { ...first, attempt_generation: 3 }
      vi.mocked(getOperatorAgent).mockResolvedValue({
        ...details(selected, "# Wrong result"),
        attempt_generation: 3,
        ...altered,
      })
      const mounted = render(inspector({ agent: selected }))
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Agent result no longer matches the selected execution."
      )
      expect(screen.queryByRole("heading", { name: "Wrong result" })).toBeNull()
      mounted.unmount()
    }
  })

  it("discards a previous tab's late fetch after selection changes", async () => {
    let resolveOld!: (value: Record<string, unknown>) => void
    vi.mocked(getOperatorAgent)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          })
      )
      .mockResolvedValueOnce(
        details({ ...first, id: "agent_fedcba9876543210" }, "# New tab")
      )
    const mounted = render(inspector())
    await waitFor(() => expect(getOperatorAgent).toHaveBeenCalledTimes(1))
    const next = { ...first, id: "agent_fedcba9876543210" }
    mounted.rerender(inspector({ agent: next }))
    expect(
      await screen.findByRole("heading", { name: "New tab" })
    ).toBeInTheDocument()
    await act(async () => resolveOld(details(first, "# Stale tab")))
    expect(screen.getByRole("heading", { name: "New tab" })).toBeInTheDocument()
    expect(screen.queryByText("Stale tab")).toBeNull()
  })

  it("discards a previous runtime's fetch and binds the replacement run", async () => {
    let resolveOld!: (value: Record<string, unknown>) => void
    vi.mocked(getOperatorAgent)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          })
      )
      .mockResolvedValueOnce(details(first, "# New runtime"))
    const mounted = render(inspector())
    await waitFor(() => expect(getOperatorAgent).toHaveBeenCalledTimes(1))
    mounted.rerender(inspector({ runId: "run_two", generation: 8 }))
    expect(
      await screen.findByRole("heading", { name: "New runtime" })
    ).toBeInTheDocument()
    await act(async () => resolveOld(details(first, "# Old runtime")))
    expect(screen.queryByText("Old runtime")).toBeNull()
    expect(getOperatorAgent).toHaveBeenLastCalledWith("target_one", first.id, {
      generation: 8,
      runId: "run_two",
    })
  })

  it("does not fetch after disconnect or retain an in-flight result on unmount", async () => {
    let resolveOld!: (value: Record<string, unknown>) => void
    vi.mocked(getOperatorAgent).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve
        })
    )
    const mounted = render(inspector())
    await waitFor(() => expect(getOperatorAgent).toHaveBeenCalledTimes(1))
    mounted.unmount()
    await act(async () => resolveOld(details(first, "# Late result")))
    expect(screen.queryByText("Late result")).toBeNull()
    render(inspector({ connected: false }))
    expect(getOperatorAgent).toHaveBeenCalledTimes(1)
  })
})
