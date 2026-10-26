import { act, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  readTransportSnapshot,
  type TransportSnapshot,
} from "./runtime-transports-model"
import { RuntimeTransportsPanel } from "./runtime-transports"

vi.mock("./runtime-transports-model", () => ({
  readTransportSnapshot: vi.fn(),
}))

const read = vi.mocked(readTransportSnapshot)
const binding = {
  connected: true,
  targetId: "runtime",
  generation: 1,
  runId: "run",
}
const snapshot = (managedURL: string): TransportSnapshot => ({
  settings: { http: [], cloudflare: [], openai: [] },
  cloudflare: {
    linked: true,
    quickURL: "",
    managedURL,
    managedID: "",
    managedHost: "",
  },
  openai: null,
})

describe("Runtime MCP transport panel", () => {
  beforeEach(() => read.mockReset())

  it("does not read runtime state when disconnected", () => {
    render(
      <RuntimeTransportsPanel binding={{ ...binding, connected: false }} />
    )
    expect(screen.getByText(/Connect a Go runtime/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled()
    expect(read).not.toHaveBeenCalled()
  })

  it("renders three independent transport domains and hides stale public URLs after disconnect", async () => {
    read.mockResolvedValue({
      settings: {
        http: [],
        cloudflare: [
          {
            key: "transports.cloudflare.auth.token",
            label: "Cloudflare MCP credential",
            kind: "secret",
            value: "<redacted>",
            secret: true,
            configured: true,
          },
        ],
        openai: [],
      },
      cloudflare: {
        linked: true,
        quickURL: "https://quick.example.com/mcp",
        managedURL: "https://managed.example.com/mcp",
        managedID: "cf-managed",
        managedHost: "managed.example.com",
      },
      openai: { enabled: true, configured: true, connected: true },
    })
    const view = render(<RuntimeTransportsPanel binding={binding} />)
    expect(
      await screen.findByText(/https:\/\/quick\.example\.com\/mcp/)
    ).toBeInTheDocument()
    expect(screen.getByText("HTTP MCP")).toBeInTheDocument()
    expect(screen.getByText("Cloudflare Quick / Managed")).toBeInTheDocument()
    expect(screen.getByText("OpenAI Secure MCP Tunnel")).toBeInTheDocument()
    expect(
      screen.getByText(
        /Managed public URL: https:\/\/managed\.example\.com\/mcp/
      )
    ).toBeInTheDocument()
    expect(screen.getByText("Cloudflare MCP credential")).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("<redacted>")
    view.rerender(
      <RuntimeTransportsPanel binding={{ ...binding, connected: false }} />
    )
    expect(
      screen.queryByText(/https:\/\/quick\.example\.com\/mcp/)
    ).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain(
      "https://managed.example.com/mcp"
    )
    expect(read).toHaveBeenCalledOnce()
  })

  it("ignores late public URL responses from a previous runtime run", async () => {
    let resolveOld!: (value: TransportSnapshot) => void
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve
        })
    )
    read.mockResolvedValueOnce(snapshot("https://current.example.com/mcp"))
    const view = render(<RuntimeTransportsPanel binding={binding} />)
    view.rerender(
      <RuntimeTransportsPanel binding={{ ...binding, runId: "run-new" }} />
    )
    expect(
      await screen.findByText(/https:\/\/current\.example\.com\/mcp/)
    ).toBeInTheDocument()
    await act(async () => resolveOld(snapshot("https://stale.example.com/mcp")))
    expect(document.body.textContent).not.toContain("stale.example.com")
    expect(read.mock.calls.map(([bound]) => bound.runId)).toEqual([
      "run",
      "run-new",
    ])
  })
})
