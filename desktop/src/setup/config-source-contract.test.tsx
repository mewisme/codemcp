import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { DesktopRuntimeClient } from "@/runtime/runtime-client"

import { createDesktopSetupClient } from "./client"
import { ConfigScopeStep } from "./config-scope"

describe("Desktop configuration source and snapshot reachability", () => {
  it("requires an exact selected runtime binding before Setup reads any configuration", async () => {
    const invoke = vi.fn(async () => [] as never)
    const unbound = createDesktopSetupClient(new DesktopRuntimeClient(invoke))
    await expect(unbound.settings()).rejects.toThrow("not bound")
    expect(invoke).not.toHaveBeenCalled()

    const bound = createDesktopSetupClient(
      new DesktopRuntimeClient(invoke, {
        targetId: "target_setup",
        generation: 3,
        runId: "run_setup",
      })
    )
    await expect(bound.settings()).resolves.toEqual([])
    expect(invoke).toHaveBeenCalledWith(
      "config.list",
      expect.objectContaining({ IncludeCatalog: true, Limit: 8, Offset: 0 }),
      false,
      "target_setup",
      3,
      "run_setup"
    )
  })

  it("renders the Go-owned masked configuration catalog in the first-class Setup scope", async () => {
    const secret = {
      Spec: {
        Key: "transports.http.mcp.auth.token",
        Label: "Managed MCP credential",
        Section: "access",
        Kind: "string",
        Secret: true,
        Writable: true,
      },
      Value: "********",
      Configured: true,
    }
    const invoke = vi.fn(async (operation: string) => {
      if (operation !== "config.list") throw new Error("unexpected operation")
      return [secret] as never
    })
    const client = createDesktopSetupClient(
      new DesktopRuntimeClient(invoke, {
        targetId: "target_setup",
        generation: 3,
        runId: "run_setup",
      })
    )
    const items = await client.settings()
    expect(items).toHaveLength(1)
    expect(items[0].Spec.Secret).toBe(true)
    expect(items[0].Configured).toBe(true)
    expect(items[0].Value).not.toContain("raw-credential")
    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke.mock.calls[0]?.[0]).toBe("config.list")
    render(
      <ConfigScopeStep
        step="access"
        settings={items}
        loading={false}
        error=""
        busyKey=""
        onSave={vi.fn()}
      />
    )
    expect(screen.getByText("Managed MCP credential")).toBeInTheDocument()
    expect(screen.getAllByText("Configured").length).toBeGreaterThan(0)
    expect(
      screen.queryByLabelText("Replace credential")
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Save" })
    ).not.toBeInTheDocument()
  })

  it("does not claim first-class UI support for source path or snapshot operations", () => {
    const setupSource = createDesktopSetupClient.toString()
    expect(setupSource).not.toContain("config.path")
    expect(setupSource).not.toContain("config.snapshot.read")
  })
})
