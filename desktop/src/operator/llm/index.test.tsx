import { invoke } from "@tauri-apps/api/core"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { LLMProvider, LLMStatus } from "@/lib/api-types"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopLLMPage } from "./index"
import {
  emptyLLMForm,
  llmInvoke,
  providerConfig,
  setLLMCredential,
  validateLLMModels,
} from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
const operator = vi.mocked(invokeDesktopRuntimeOperation)
const protectedInvoke = vi.mocked(invoke)
const binding = {
  targetId: "target_llm",
  runId: "run_llm",
  generation: 7,
  connected: true,
}

const ollama: LLMProvider = {
  id: "ollama",
  name: "Ollama",
  protocol: "openai",
  base_url: "http://localhost:11434/v1",
  model: "qwen3:8b",
  auth_mode: "none",
  discovery: "ollama-tags",
  core: true,
  selected: true,
  configured: true,
  readiness: "ready",
  credential: {
    provider_id: "ollama",
    configured: false,
    preview: "not configured",
  },
}
const custom: LLMProvider = {
  id: "example",
  name: "Example",
  protocol: "openai",
  base_url: "https://api.example.com/v1",
  model: "vendor/base",
  auth_mode: "bearer",
  discovery: "openai-models",
  core: false,
  selected: false,
  configured: false,
  readiness: "degraded",
  reason: "API key is not configured",
  credential: {
    provider_id: "example",
    configured: true,
    preview: "************",
  },
}
const status: LLMStatus = {
  active_provider: "ollama",
  active: ollama,
  providers: [ollama, custom],
}
let response = structuredClone(status)
function mockTransport() {
  operator.mockImplementation(async (operation, input) => {
    if (operation === "llm.status") return response
    if (operation === "llm.provider.list") return response.providers
    if (operation === "llm.provider.get")
      return response.providers.find(
        (item) => item.id === (input as { id: string }).id
      )
    if (operation === "llm.provider.models") {
      const req = input as {
        id: string
        query: { search: string; offset: number }
      }
      return {
        provider_id: req.id,
        total_catalog: 2,
        matched: 2,
        offset: req.query.offset,
        limit: 35,
        returned: 2,
        has_more: false,
        sort: [],
        query_capabilities: { filters: [], sorts: [], recommendation: false },
        models: [
          { id: "vendor/model-a", name: "Model A", context_length: 65536 },
          { id: "vendor/model-b" },
        ],
      }
    }
    if (operation === "llm.provider.configure") return custom
    if (operation === "llm.provider.add") return custom
    if (operation === "llm.provider.select")
      return { ...custom, selected: true }
    if (operation === "llm.provider.probe")
      return { provider_id: "example", readiness: "ready" }
    if (operation === "llm.provider.credential.clear")
      return {
        provider_id: "example",
        configured: false,
        preview: "not configured",
      }
    if (operation === "llm.provider.remove")
      return { provider_id: "example", removed: true }
    return {}
  })
  protectedInvoke.mockResolvedValue({
    provider_id: "example",
    configured: true,
    preview: "********",
  })
}
beforeEach(() => {
  operator.mockReset()
  protectedInvoke.mockReset()
  response = structuredClone(status)
  mockTransport()
})

describe("Conventional Desktop LLM Go operator page", () => {
  it("selects a custom provider through the authenticated Go session", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: /Example.*example/ })
    )
    await user.click(screen.getByRole("button", { name: "Use provider" }))
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.select",
        { id: "example" },
        false,
        "target_llm",
        7,
        "run_llm"
      )
    )
  })

  it("removes a custom provider only after the destructive dialog confirms the current run", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: /Example.*example/ })
    )
    await user.click(screen.getByRole("button", { name: "Remove provider" }))
    expect(operator).not.toHaveBeenCalledWith(
      "llm.provider.remove",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Remove provider",
      })
    )
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.remove",
        { id: "example" },
        true,
        "target_llm",
        7,
        "run_llm"
      )
    )
  })

  it("loads a provider list, status, core guards, model discovery and selection through bound runtime", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: /Ollama.*ollama/ })
    )
    expect(screen.getByRole("button", { name: "Use provider" })).toBeDisabled()
    expect(screen.queryByRole("button", { name: /Remove provider/ })).toBeNull()
    await user.click(screen.getByRole("tab", { name: "Models" }))
    expect(await screen.findByText("Model A")).toBeInTheDocument()
    await user.click(screen.getAllByRole("button", { name: "Use model" })[0])
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.configure",
        { id: "ollama", model: "vendor/model-a" },
        false,
        "target_llm",
        7,
        "run_llm"
      )
    )
  })
  it("sends model search through Go and probes provider readiness without changing selection", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: /Example.*example/ })
    )
    await user.click(screen.getByRole("button", { name: "Probe readiness" }))
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.probe",
        { id: "example" },
        false,
        "target_llm",
        7,
        "run_llm"
      )
    )
    await user.click(screen.getByRole("tab", { name: "Models" }))
    await user.type(
      screen.getByRole("textbox", { name: "Search models" }),
      "vendor"
    )
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.models",
        {
          id: "example",
          query: {
            search: "vendor",
            offset: 0,
            limit: 35,
            refresh: false,
            check_access: false,
          },
        },
        false,
        "target_llm",
        7,
        "run_llm"
      )
    )
    await user.click(
      screen.getByRole("checkbox", { name: "Check model access through Go" })
    )
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.models",
        {
          id: "example",
          query: {
            search: "vendor",
            offset: 0,
            limit: 35,
            refresh: false,
            check_access: true,
          },
        },
        false,
        "target_llm",
        7,
        "run_llm"
      )
    )
    expect(
      operator.mock.calls.some(
        ([operation]) => operation === "llm.provider.select"
      )
    ).toBe(false)
  })
  it("adds a provider via Go after local validation and never serializes secret into the config", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(screen.getByRole("button", { name: "Add provider" }))
    await user.type(
      screen.getByRole("textbox", { name: "Provider ID" }),
      "newllm"
    )
    await user.type(screen.getByRole("textbox", { name: "Name" }), "New LLM")
    await user.type(
      screen.getByRole("textbox", { name: "Base URL" }),
      "https://api.example.com/v1"
    )
    await user.click(screen.getByRole("button", { name: "Create provider" }))
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.add",
        {
          id: "newllm",
          config: expect.objectContaining({
            name: "New LLM",
            protocol: "openai",
          }),
        },
        false,
        "target_llm",
        7,
        "run_llm"
      )
    )
    expect(JSON.stringify(operator.mock.calls)).not.toContain("api_key")
  })
  it("sets a credential only via privileged one-time native command with target/run fencing and masked result", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: /Example.*example/ })
    )
    await user.click(screen.getByRole("tab", { name: "Credentials" }))
    expect(screen.getByText("************")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Enter new API key" }))
    await user.type(
      screen.getByLabelText("One-time API key"),
      "sk-sentinel-not-in-logs"
    )
    await user.click(
      screen.getByRole("button", { name: "Store credential securely" })
    )
    await waitFor(() =>
      expect(protectedInvoke).toHaveBeenCalledWith(
        "desktop_llm_credential_set",
        {
          provider_id: "example",
          credential: "sk-sentinel-not-in-logs",
          expected_target_id: "target_llm",
          expected_generation: 7,
          expected_run_id: "run_llm",
        }
      )
    )
    expect(screen.queryByLabelText("One-time API key")).not.toBeInTheDocument()
    expect(
      operator.mock.calls.some(([id]) => id === "llm.provider.credential.set")
    ).toBe(false)
    expect(document.body.textContent).not.toContain("sk-sentinel-not-in-logs")
  })
  it("requires destructive confirmation before removing custom provider or clearing a managed credential", async () => {
    const user = userEvent.setup()
    render(<DesktopLLMPage binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: /Example.*example/ })
    )
    await user.click(screen.getByRole("button", { name: "Remove provider" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      })
    )
    expect(
      operator.mock.calls.some(([id]) => id === "llm.provider.remove")
    ).toBe(false)
    await user.click(screen.getByRole("tab", { name: "Credentials" }))
    await user.click(
      screen.getByRole("button", { name: "Clear managed credential" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Clear credential",
      })
    )
    await waitFor(() =>
      expect(operator).toHaveBeenCalledWith(
        "llm.provider.credential.clear",
        { id: "example" },
        true,
        "target_llm",
        7,
        "run_llm"
      )
    )
  })
  it("blocks all Go and protected credential operations on a stale session and rejects foreign model catalog", async () => {
    expect(() =>
      llmInvoke({ ...binding, connected: false }, "llm.status")
    ).toThrow("unavailable")
    expect(() =>
      setLLMCredential({ ...binding, runId: undefined }, "example", "secret")
    ).toThrow("unavailable")
    expect(() =>
      providerConfig({ ...emptyLLMForm, base_url: "https://example.com" })
    ).toThrow("required")
    expect(() =>
      validateLLMModels(
        {
          provider_id: "wrong",
          matched: 0,
          has_more: false,
          models: [],
        } as never,
        "example"
      )
    ).toThrow("Invalid Go")
    expect(protectedInvoke).not.toHaveBeenCalled()
    expect(operator).not.toHaveBeenCalled()
  })
  it("ignores a late provider status response after changing the target", async () => {
    let resolveOld!: (value: LLMStatus) => void
    const pending = new Promise<LLMStatus>((resolve) => {
      resolveOld = resolve
    })
    operator.mockImplementation(async (op, ...rest) => {
      if (op === "llm.status" && rest[2] === "target_llm") return pending
      if (op === "llm.status") return status
      if (op === "llm.provider.list") return status.providers
      if (op === "llm.provider.get")
        return status.providers.find(
          (item) => item.id === (rest[0] as { id: string }).id
        )
      return {}
    })
    const view = render(<DesktopLLMPage binding={binding} />)
    await waitFor(() =>
      expect(operator.mock.calls.some(([op]) => op === "llm.status")).toBe(true)
    )
    view.rerender(
      <DesktopLLMPage
        binding={{
          ...binding,
          targetId: "other",
          runId: "other-run",
          generation: 8,
        }}
      />
    )
    resolveOld({ ...status, providers: [{ ...ollama, name: "OLD SESSION" }] })
    expect(
      await screen.findByRole("button", { name: /Ollama.*ollama/ })
    ).toBeInTheDocument()
    expect(screen.queryByText("OLD SESSION")).not.toBeInTheDocument()
  })
})
