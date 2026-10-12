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
    Key: "http.mcp.port",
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

  it("disables every mutation when session data is stale, then enables canonical edits", async () => {
    const save = vi.fn().mockResolvedValue(true)
    const user = userEvent.setup()
    const base = {
      step: "runtime" as const,
      settings: [port, secret],
      loading: false,
      error: "",
      busyKey: "",
      onSave: save,
    }
    const view = render(<ConfigScopeStep {...base} editable={false} />)
    const actions = screen
      .getAllByRole("button")
      .filter((button) =>
        /Clear|Save|Verify|Rotate/.test(button.textContent ?? "")
      )
    expect(actions.length).toBeGreaterThanOrEqual(3)
    expect(actions.every((button) => button.hasAttribute("disabled"))).toBe(
      true
    )
    expect(screen.getByLabelText("Value")).toBeDisabled()

    view.rerender(<ConfigScopeStep {...base} editable />)
    await user.clear(screen.getByLabelText("Value"))
    await user.type(screen.getByLabelText("Value"), "40130")
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(save).toHaveBeenCalledWith(port, "40130", "set")
    expect(toast.success).toHaveBeenCalledWith("Configuration updated")
  })

  it("keeps managed credentials masked and disables concurrent Rotate and Verify", () => {
    const base = {
      step: "runtime" as const,
      settings: [secret],
      loading: false,
      error: "",
      busyKey: secret.Spec.Key,
      onSave: vi.fn(),
    }
    render(<ConfigScopeStep {...base} />)
    expect(screen.getByText("Managed credential")).toBeInTheDocument()
    expect(screen.getByLabelText("Replace credential")).toHaveAttribute(
      "type",
      "password"
    )
    expect(screen.getByRole("button", { name: "Rotate" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Verify" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
  })
})
