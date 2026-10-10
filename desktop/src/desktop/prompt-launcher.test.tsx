import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DesktopPromptLauncher } from "./prompt-launcher"
import { invokeDesktopRuntimeOperation } from "./native"
import { toast } from "sonner"

vi.mock("./native", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }))

const prompt = {
  scope: "workspace",
  definition: {
    version: 1,
    name: "review",
    arguments: [{ name: "topic", required: true }],
    messages: [
      { role: "user", content: { type: "text", text: "Review {{topic}}" } },
    ],
  },
}

function setup(
  messages = [
    { role: "user", content: { type: "text", text: "Review changes" } },
  ]
) {
  const invoke = vi.mocked(invokeDesktopRuntimeOperation)
  invoke.mockImplementation(async (operation: string) => {
    switch (operation) {
      case "workspace.list":
        return [{ id: "ws_safe", path: "/worktree/safe" }]
      case "prompt.list":
        return [prompt]
      case "prompt.get":
        return { messages }
      case "managed-agent.spawn":
        return { id: "agent_0123456789abcdef" }
      default:
        throw new Error(`unexpected operation ${operation}`)
    }
  })
  const onOpenChange = vi.fn()
  render(
    <DesktopPromptLauncher
      open
      onOpenChange={onOpenChange}
      targetId="runtime_target"
      generation={5}
      runId="run_safe"
    />
  )
  return { invoke, onOpenChange }
}

describe("Desktop slash Prompt launcher", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("resolves exact workspace Prompt and spawns an agent using canonical rendered text", async () => {
    const { invoke, onOpenChange } = setup()
    fireEvent.click(await screen.findByRole("button", { name: "/review" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Argument topic" }), {
      target: { value: "changes" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Run Prompt" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "managed-agent.spawn",
        { workspace_id: "ws_safe", prompt: "Review changes" },
        false,
        "runtime_target",
        5,
        "run_safe"
      )
    )
    expect(invoke).toHaveBeenCalledWith(
      "prompt.get",
      {
        workspace_id: "ws_safe",
        name: "review",
        arguments: { topic: "changes" },
      },
      false,
      "runtime_target",
      5,
      "run_safe"
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(toast.success).toHaveBeenCalledWith("Prompt /review started")
  })

  it("rejects missing required arguments without spawning", async () => {
    const { invoke } = setup()
    fireEvent.click(await screen.findByRole("button", { name: "/review" }))
    fireEvent.click(screen.getByRole("button", { name: "Run Prompt" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Missing required argument"
    )
    expect(invoke).not.toHaveBeenCalledWith(
      "managed-agent.spawn",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("does not flatten multi-message conversations", async () => {
    const { invoke, onOpenChange } = setup([
      { role: "user", content: { type: "text", text: "Question" } },
      { role: "assistant", content: { type: "text", text: "Answer" } },
    ])
    fireEvent.click(await screen.findByRole("button", { name: "/review" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Argument topic" }), {
      target: { value: "changes" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Run Prompt" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "exactly one user"
    )
    expect(invoke).not.toHaveBeenCalledWith(
      "managed-agent.spawn",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it("requires exact slash names rather than fuzzy matches", async () => {
    setup()
    await screen.findByRole("button", { name: "/review" })
    fireEvent.change(screen.getByRole("textbox", { name: "Slash Prompt" }), {
      target: { value: "/rev" },
    })
    expect(screen.getByRole("button", { name: "Run Prompt" })).toBeDisabled()
    expect(
      screen.getByText("No exact Prompt matches this workspace.")
    ).toBeInTheDocument()
  })
})
