import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopPromptManager } from "./index"
import {
  definitionFromForm,
  injectablePromptText,
  loadPrompts,
  removePrompt,
  savePrompt,
} from "./model"
import { DesktopPromptResourcesPage } from "./page"
import { DesktopSkillManager } from "./skills"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target_one",
  generation: 3,
  runId: "run_one",
  connected: true,
}
Object.defineProperty(HTMLElement.prototype, "hasPointerCapture", {
  configurable: true,
  value: () => false,
})
Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
  configurable: true,
  value: () => {},
})
Object.defineProperty(HTMLElement.prototype, "releasePointerCapture", {
  configurable: true,
  value: () => {},
})
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
  configurable: true,
  value: () => {},
})

const globalPrompt = {
  scope: "global" as const,
  definition: {
    version: 1,
    name: "review",
    description: "Global review",
    messages: [
      {
        role: "user" as const,
        content: { type: "text" as const, text: "Review {{topic}}" },
      },
    ],
    arguments: [
      { name: "topic", description: "Review subject", required: true },
    ],
  },
}
const workspacePrompt = {
  ...globalPrompt,
  scope: "workspace" as const,
  definition: {
    ...globalPrompt.definition,
    name: "local",
    description: "Local prompt",
    messages: [
      {
        role: "user" as const,
        content: { type: "text" as const, text: "Local" },
      },
    ],
    arguments: [],
  },
}
const workspaces = [{ id: "ws_one", path: "/project/one" }]
function setup() {
  invoke.mockImplementation(async (operation, input) => {
    if (operation === "workspace.list") return workspaces
    if (operation === "prompt.list")
      return (input as { workspace_id: string }).workspace_id
        ? [globalPrompt, workspacePrompt]
        : [globalPrompt]
    if (operation === "prompt.get") {
      const req = input as { arguments?: Record<string, string> }
      if (!req.arguments?.topic)
        throw new Error("required prompt argument topic is missing")
      return {
        messages: [
          {
            role: "user",
            content: { type: "text", text: "Review " + req.arguments.topic },
          },
        ],
      }
    }
    if (operation === "prompt.create" || operation === "prompt.update")
      return { scope: "workspace", definition: workspacePrompt.definition }
    if (operation === "prompt.delete") return { deleted: true }
    if (operation === "skill.inventory.list")
      return {
        effective: true,
        skills: [
          {
            name: "managed-one",
            description: "Tracked GitHub Skill",
            scope: "workspace",
            source: ".cm",
            path: "/project/one/.cm/skills/managed-one/SKILL.md",
            managed: true,
            read_only: false,
          },
          {
            name: "builtin-one",
            description: "Provider Skill",
            scope: "provider",
            source: "builtin",
            path: "",
            managed: false,
            read_only: true,
          },
        ],
      }
    if (operation === "skill.inventory.info")
      return {
        name: (input as { name: string }).name,
        description: "Tracked metadata",
        scope: "workspace",
        source: ".cm",
        path: "/project/one",
        managed: (input as { name: string }).name === "managed-one",
        read_only: (input as { name: string }).name !== "managed-one",
      }
    if (
      operation === "skill.install" ||
      operation === "skill.remove" ||
      operation === "skill.update"
    )
      return { skills: [] }
    return {}
  })
}
beforeEach(() => {
  invoke.mockReset()
  setup()
})

describe("Prompt Manager Go scope and Preview", () => {
  it("creates a global Prompt with the active run, target and generation", async () => {
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await screen.findByRole("button", { name: /review/ })
    await user.click(screen.getByRole("button", { name: "New Prompt" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "draft")
    await user.type(
      screen.getByRole("textbox", { name: "User message template" }),
      "Draft {{subject}}"
    )
    await user.type(
      screen.getByRole("textbox", { name: /Arguments/ }),
      "subject | required | Subject"
    )
    await user.click(screen.getByRole("button", { name: "Create Prompt" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "prompt.create",
        {
          scope: "global",
          workspace_id: "",
          definition: expect.objectContaining({
            name: "draft",
            arguments: [
              { name: "subject", required: true, description: "Subject" },
            ],
          }),
        },
        false,
        "target_one",
        3,
        "run_one"
      )
    )
  })
  it("updates an existing workspace Prompt without creating a duplicate", async () => {
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await screen.findByRole("button", { name: /review/ })
    await user.click(
      screen.getByRole("combobox", { name: "Prompt manager workspace scope" })
    )
    await user.keyboard("{ArrowDown}{Enter}")
    await user.click(await screen.findByRole("button", { name: /local/ }))
    await user.clear(
      screen.getByRole("textbox", { name: "User message template" })
    )
    await user.type(
      screen.getByRole("textbox", { name: "User message template" }),
      "Updated local"
    )
    await user.click(screen.getByRole("button", { name: "Save Prompt" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "prompt.update",
        {
          scope: "workspace",
          workspace_id: "ws_one",
          definition: expect.objectContaining({
            name: "local",
            messages: [
              {
                role: "user",
                content: { type: "text", text: "Updated local" },
              },
            ],
          }),
        },
        false,
        "target_one",
        3,
        "run_one"
      )
    )
    expect(
      invoke.mock.calls.some(([operation]) => operation === "prompt.create")
    ).toBe(false)
  })
  it("denies inherited deletion and requires confirmation before scoped delete", async () => {
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await screen.findByRole("button", { name: /review/ })
    await user.click(
      screen.getByRole("combobox", { name: "Prompt manager workspace scope" })
    )
    await user.keyboard("{ArrowDown}{Enter}")
    await user.click(
      await screen.findByRole("button", { name: /review.*Inherited/ })
    )
    expect(
      screen.queryByRole("button", { name: "Delete this scope" })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /local/ }))
    await user.click(screen.getByRole("button", { name: "Delete this scope" }))
    expect(
      within(screen.getByRole("alertdialog")).getByText(
        /global source will not be deleted/
      )
    ).toBeInTheDocument()
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      })
    )
    expect(
      invoke.mock.calls.some(([operation]) => operation === "prompt.delete")
    ).toBe(false)
    await user.click(screen.getByRole("button", { name: "Delete this scope" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Delete Prompt",
      })
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "prompt.delete",
        { scope: "workspace", workspace_id: "ws_one", name: "local" },
        true,
        "target_one",
        3,
        "run_one"
      )
    )
    expect(
      invoke.mock.calls.filter(([operation]) => operation === "prompt.delete")
    ).toHaveLength(1)
  })
  it("rejects failed Go Prompt writes and scoped deletes without success feedback", async () => {
    invoke.mockImplementation(async (operation, input) => {
      if (operation === "workspace.list") return workspaces
      if (operation === "prompt.list")
        return (input as { workspace_id: string }).workspace_id
          ? [globalPrompt, workspacePrompt]
          : [globalPrompt]
      if (operation === "prompt.update")
        throw new Error("Go rejected stale Prompt update")
      if (operation === "prompt.delete")
        throw new Error("Go denied scoped Prompt deletion")
      return {}
    })
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await screen.findByRole("button", { name: /review/ })
    await user.click(
      screen.getByRole("combobox", { name: "Prompt manager workspace scope" })
    )
    await user.keyboard("{ArrowDown}{Enter}")
    await user.click(await screen.findByRole("button", { name: /local/ }))
    await user.click(screen.getByRole("button", { name: "Save Prompt" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Go rejected stale Prompt update"
    )
    expect(screen.queryByText("Prompt saved by Go")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Delete this scope" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Delete Prompt",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Go denied scoped Prompt deletion"
    )
    expect(screen.getByRole("button", { name: /local/ })).toBeInTheDocument()
  })
  it("blocks mutation when runtime generation or run binding is unavailable", async () => {
    const stale = { ...binding, generation: undefined }
    const missingRun = { ...binding, runId: "" }
    expect(() =>
      savePrompt(
        stale,
        "workspace",
        "ws_one",
        "create",
        workspacePrompt.definition
      )
    ).toThrow("Runtime binding")
    expect(() =>
      removePrompt(missingRun, "workspace", "ws_one", "local")
    ).toThrow("Runtime binding")
    render(<DesktopPromptManager binding={{ ...binding, connected: false }} />)
    expect(screen.getByRole("button", { name: "New Prompt" })).toBeDisabled()
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connect to a runtime"
    )
    expect(invoke).not.toHaveBeenCalled()
  })
  it("keeps global Prompt inherited and explicitly creates workspace override", async () => {
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    expect(
      await screen.findByRole("button", { name: /review/ })
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("combobox", { name: "Prompt manager workspace scope" })
    )
    await user.keyboard("{ArrowDown}{Enter}")
    const inherited = await screen.findByRole("button", {
      name: /review.*Inherited/,
    })
    await user.click(inherited)
    expect(
      screen.getByText(/Save creates a workspace override/)
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Create workspace override" })
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "prompt.create",
        expect.objectContaining({
          scope: "workspace",
          workspace_id: "ws_one",
          definition: expect.objectContaining({ name: "review" }),
        }),
        false,
        "target_one",
        3,
        "run_one"
      )
    )
    expect(invoke.mock.calls.some((row) => row[0] === "prompt.update")).toBe(
      false
    )
  })
  it("passes supplied required arguments to Go renderer, never interpolates in React", async () => {
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await user.click(await screen.findByRole("button", { name: /review/ }))
    await user.type(screen.getByRole("textbox", { name: /topic/ }), "Security")
    await user.click(screen.getByRole("button", { name: "Render preview" }))
    expect(
      await screen.findByLabelText("Go-rendered Prompt preview")
    ).toHaveTextContent("Review Security")
    expect(invoke).toHaveBeenCalledWith(
      "prompt.get",
      {
        workspace_id: "",
        name: "review",
        arguments: { topic: "Security" },
      },
      false,
      "target_one",
      3,
      "run_one"
    )
  })
  it("refuses inherited deletion, rejects malformed arguments and strips injection of multi-role responses", async () => {
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await screen.findByRole("button", { name: /review/ })
    await user.click(screen.getByRole("button", { name: "New Prompt" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "safe")
    await user.type(
      screen.getByRole("textbox", { name: "User message template" }),
      "Write {{bad}}"
    )
    await user.type(
      screen.getByRole("textbox", { name: /Arguments/ }),
      "bad | risky"
    )
    await user.click(screen.getByRole("button", { name: "Create Prompt" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "required or optional"
    )
    expect(invoke.mock.calls.some((row) => row[0] === "prompt.create")).toBe(
      false
    )
    expect(() =>
      injectablePromptText({
        messages: [
          { role: "user", content: { type: "text", text: "hi" } },
          { role: "assistant", content: { type: "text", text: "reply" } },
        ],
      })
    ).toThrow("single nonempty user")
    expect(() =>
      injectablePromptText({
        messages: [
          {
            role: "user",
            content: { type: "text", text: "x".repeat(65537) },
          },
        ],
      })
    ).toThrow("native draft insertion limit")
  })
  it("does not show an old Go preview after selecting another Prompt", async () => {
    let resolvePreview!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      resolvePreview = resolve
    })
    invoke.mockImplementation(async (operation) => {
      if (operation === "workspace.list") return workspaces
      if (operation === "prompt.list") return [globalPrompt, workspacePrompt]
      if (operation === "prompt.get") return pending
      return {}
    })
    const user = userEvent.setup()
    render(<DesktopPromptManager binding={binding} />)
    await user.click(await screen.findByRole("button", { name: /review/ }))
    await user.type(screen.getByRole("textbox", { name: /topic/ }), "Security")
    await user.click(screen.getByRole("button", { name: "Render preview" }))
    await waitFor(() =>
      expect(invoke.mock.calls.some((call) => call[0] === "prompt.get")).toBe(
        true
      )
    )
    await user.click(screen.getByRole("button", { name: /local/ }))
    resolvePreview({
      messages: [
        { role: "user", content: { type: "text", text: "OLD PREVIEW" } },
      ],
    })
    await waitFor(() =>
      expect(
        screen.queryByLabelText("Go-rendered Prompt preview")
      ).not.toBeInTheDocument()
    )
    expect(screen.queryByText("OLD PREVIEW")).toBeNull()
  })
  it("guards invalid scope binding before any mutation", async () => {
    expect(() =>
      savePrompt(binding, "global", "ws_one", "create", globalPrompt.definition)
    ).toThrow("Global Prompts")
    expect(() => removePrompt(binding, "workspace", "", "review")).toThrow(
      "Select a workspace"
    )
    await expect(
      loadPrompts({ ...binding, connected: false }, "ws_one")
    ).rejects.toThrow("Runtime binding")
    expect(invoke).not.toHaveBeenCalled()
    expect(() =>
      definitionFromForm({
        name: "bad/name",
        description: "",
        text: "hello",
        argumentsText: "",
      })
    ).toThrow("Prompt name")
  })
})

describe("Skill Manager human operator gates", () => {
  it("shows Go provenance, prevents provider remove, and confirms scoped managed updates", async () => {
    const user = userEvent.setup()
    render(<DesktopSkillManager binding={binding} />)
    await user.click(await screen.findByRole("button", { name: /builtin-one/ }))
    expect(
      screen.getByRole("button", { name: "Remove managed Skill" })
    ).toBeDisabled()
    await user.click(
      screen.getByRole("combobox", { name: "Skill workspace scope" })
    )
    await user.keyboard("{ArrowDown}{Enter}")
    await user.click(await screen.findByRole("button", { name: /managed-one/ }))
    await user.click(
      screen.getByRole("button", { name: "Update managed Skill" })
    )
    const confirm = screen.getByRole("alertdialog")
    expect(
      within(confirm).getByText(/changes the managed Skill/)
    ).toBeInTheDocument()
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }))
    expect(invoke.mock.calls.some((row) => row[0] === "skill.update")).toBe(
      false
    )
    await user.click(
      screen.getByRole("button", { name: "Update managed Skill" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm update",
      })
    )
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "skill.update",
        {
          scope: { workspace_id: "ws_one" },
          name: "managed-one",
        },
        true,
        "target_one",
        3,
        "run_one"
      )
    )
  })
  it("reports rejected high-risk Skill installations without treating them as committed", async () => {
    const user = userEvent.setup()
    invoke.mockImplementation(async (op) => {
      if (op === "skill.inventory.list") return { effective: true, skills: [] }
      if (op === "workspace.list") return workspaces
      if (op === "skill.install")
        throw new Error("skill security risk review is required")
      return {}
    })
    render(<DesktopSkillManager binding={binding} />)
    await user.type(
      screen.getByRole("textbox", { name: "GitHub source" }),
      "owner/repository"
    )
    await user.type(
      screen.getByRole("textbox", { name: "Skill selector" }),
      "reviewer"
    )
    await user.click(
      screen.getByRole("button", { name: "Review installation" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm install",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "risk review is required"
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})

it("exposes dedicated Prompt, Skills and classified human/agent-only resources on /prompts", async () => {
  const user = userEvent.setup()
  render(
    <MemoryRouter initialEntries={["/prompts"]}>
      <DesktopPromptResourcesPage binding={binding} />
    </MemoryRouter>
  )
  const tabs = screen.getByRole("tablist", { name: "Authored resources" })
  expect(within(tabs).getByRole("tab", { name: "Prompts" })).toHaveAttribute(
    "data-state",
    "active"
  )
  await user.click(within(tabs).getByRole("tab", { name: "Skills" }))
  expect(
    await screen.findByRole("region", { name: "Skill Manager" })
  ).toBeInTheDocument()
  await user.click(
    within(tabs).getByRole("tab", { name: "Rules, Memory & Plans" })
  )
  expect(
    screen.getByText(/agent-only tools cannot be promoted/)
  ).toBeInTheDocument()
  expect(
    screen.getByText(/No URL injection or automatic submission/)
  ).toBeInTheDocument()
})
