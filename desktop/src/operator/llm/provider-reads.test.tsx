import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopLLMPage } from "./index"
import { readLLMProvider, readLLMProviders } from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target_llm",
  runId: "run_llm",
  generation: 3,
  connected: true,
}
const provider = (id: string) => ({
  id,
  name: id,
  protocol: "openai",
  base_url: "https://fixture.invalid/v1",
  model: "fixture/model",
  auth_mode: "bearer",
  discovery: "none",
  core: false,
  selected: id === "first",
  configured: true,
  readiness: "ready",
  credential: { provider_id: id, configured: true, preview: "********" },
})

beforeEach(() => {
  invoke.mockReset()
})

it("uses authenticated canonical provider list and detail, not status inventory", async () => {
  invoke.mockImplementation(async (operation, input) => {
    if (operation === "llm.status")
      return {
        active_provider: "first",
        active: provider("first"),
        providers: [],
      }
    if (operation === "llm.provider.list")
      return [provider("first"), provider("second")]
    if (operation === "llm.provider.get")
      return provider((input as { id: string }).id)
    if (operation === "llm.provider.models")
      return {
        provider_id: (input as { id: string }).id,
        matched: 0,
        has_more: false,
        models: [],
      }
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopLLMPage binding={binding} />)
  await user.click(
    await screen.findByRole("button", { name: /second.*second/ })
  )
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "llm.provider.get",
      { id: "second" },
      false,
      "target_llm",
      3,
      "run_llm"
    )
  )
  expect(await screen.findByText("Credential: configured")).toBeInTheDocument()
  await user.click(screen.getByRole("tab", { name: "Credentials" }))
  expect(screen.getByText("********")).toBeInTheDocument()
  expect(invoke).toHaveBeenCalledWith(
    "llm.provider.list",
    {},
    false,
    "target_llm",
    3,
    "run_llm"
  )
  expect(JSON.stringify(invoke.mock.calls)).not.toContain("api_key")
})

it("rejects missing, foreign, malformed and duplicated provider reads", async () => {
  invoke.mockResolvedValueOnce([provider("first"), provider("first")])
  await expect(readLLMProviders(binding)).rejects.toThrow("Duplicate")
  invoke.mockResolvedValueOnce(provider("foreign"))
  await expect(readLLMProvider(binding, "first")).rejects.toThrow("Invalid Go")
  invoke.mockResolvedValueOnce({
    ...provider("first"),
    credential: { provider_id: "foreign" },
  })
  await expect(readLLMProvider(binding, "first")).rejects.toThrow("Invalid Go")
  await expect(readLLMProvider(binding, "")).rejects.toThrow("required")
  await expect(
    readLLMProvider({ ...binding, connected: false }, "first")
  ).rejects.toThrow("unavailable")
  expect(invoke).toHaveBeenCalledTimes(3)
})
