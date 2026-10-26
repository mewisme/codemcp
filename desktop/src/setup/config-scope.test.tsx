import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { SettingResult } from "@/lib/api-types"

import { ConfigScopeStep } from "./config-scope"

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))

const port: SettingResult = {
  Spec: {
    Key: "transports.http.mcp.port",
    Label: "MCP HTTP port",
    Section: "runtime",
    Description: "Port to accept MCP requests",
    Kind: "int",
    Editable: true,
    Sensitive: false,
    Writable: true,
    Secret: false,
    Clearable: true,
    Verifiable: true,
  },
  Value: "40125",
  RuntimeReloaded: false,
}
const secret: SettingResult = {
  Spec: {
    Key: "runtime.credential",
    Label: "Managed credential",
    Section: "runtime",
    Description: "Sensitive runtime credential",
    Kind: "string",
    Editable: true,
    Sensitive: true,
    Writable: true,
    Secret: true,
    Clearable: true,
    Rotatable: true,
    Verifiable: true,
  },
  Value: "",
  Configured: true,
  RuntimeReloaded: false,
}
const codeGraph: SettingResult = {
  Spec: {
    Key: "integrations.codegraph.enabled",
    Label: "CodeGraph enabled",
    Section: "integrations",
    Kind: "bool",
    Description: "Enable CodeGraph",
    Editable: true,
    Sensitive: false,
    Writable: true,
    Secret: false,
    Clearable: false,
  },
  Value: "true",
  RuntimeReloaded: false,
}

describe("Setup canonical configuration states", () => {
  beforeEach(() => vi.clearAllMocks())

  it("shows a useful inline error with retry instead of a blank panel or duplicate toast", async () => {
    const retry = vi.fn()
    const user = userEvent.setup()
    render(
      <ConfigScopeStep
        step="runtime"
        settings={[]}
        loading={false}
        error="Configuration service unavailable"
        busyKey=""
        onSave={vi.fn()}
        onRetry={retry}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Configuration service unavailable"
    )
    await user.click(
      screen.getByRole("button", { name: "Retry configuration" })
    )
    expect(retry).toHaveBeenCalledOnce()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("distinguishes offline, no target, loading and an empty scope", () => {
    const base = {
      step: "runtime" as const,
      settings: [] as SettingResult[],
      loading: false,
      error: "",
      busyKey: "",
      onSave: vi.fn(),
    }
    const view = render(<ConfigScopeStep {...base} availability="no-target" />)
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Select a runtime target"
    )
    view.rerender(<ConfigScopeStep {...base} availability="offline" />)
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Runtime session unavailable"
    )
    view.rerender(<ConfigScopeStep {...base} loading />)
    expect(
      screen.getByText(/Loading the complete config inventory/)
    ).toBeInTheDocument()
    view.rerender(<ConfigScopeStep {...base} />)
    expect(screen.getByText(/no user-facing config keys/)).toBeInTheDocument()
  })

  it("only allows the Desktop-authorized CodeGraph mutation when the session is current", async () => {
    const save = vi.fn().mockResolvedValue(true)
    const user = userEvent.setup()
    const base = {
      step: "integrations" as const,
      settings: [codeGraph],
      loading: false,
      error: "",
      busyKey: "",
      onSave: save,
    }
    const view = render(<ConfigScopeStep {...base} editable={false} />)
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

    view.rerender(<ConfigScopeStep {...base} editable />)
    await user.click(screen.getByRole("switch"))
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(save).toHaveBeenCalledWith(codeGraph, "false", "set")
    expect(toast.success).toHaveBeenCalledWith("Configuration updated")
  })

  it("keeps generic runtime configuration and credentials read-only", () => {
    const base = {
      step: "runtime" as const,
      settings: [port, secret],
      loading: false,
      error: "",
      busyKey: "",
      onSave: vi.fn(),
    }
    const view = render(<ConfigScopeStep {...base} />)
    expect(screen.getByText("MCP HTTP port")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Save" })
    ).not.toBeInTheDocument()
    view.rerender(<ConfigScopeStep {...base} settings={[secret]} />)
    expect(screen.getByText("Managed credential")).toBeInTheDocument()
    expect(
      screen.queryByLabelText("Replace credential")
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Save" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Rotate" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Clear" })
    ).not.toBeInTheDocument()
    expect(screen.getAllByText("Configured").length).toBeGreaterThan(0)
  })
})
