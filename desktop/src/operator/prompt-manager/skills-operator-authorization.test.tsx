import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopSkillManager } from "./skills"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target",
  generation: 4,
  runId: "run",
  connected: true,
}

beforeEach(() => {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
  Element.prototype.scrollIntoView = () => {}
  invoke.mockReset()
  invoke.mockImplementation(async (name, request) => {
    if (name === "workspace.list") return [{ id: "ws_local", path: "/local" }]
    if (name === "skill.inventory.list")
      return {
        effective: true,
        skills: [
          {
            name: "local",
            description: "Local fixture",
            source: "native",
            path: "/local/.cm/skills/local/SKILL.md",
            scope: "workspace",
            managed: true,
            read_only: false,
          },
        ],
      }
    if (name === "skill.inventory.info")
      return {
        name: (request as { name: string }).name,
        description: "Go owned fixture",
        source: "native",
        path: "/local/.cm/skills/local/SKILL.md",
        scope: "workspace",
        managed: true,
        read_only: false,
      }
    return {}
  })
})

it("uses Go-owned inventory details and confirms removal on the selected workspace scope", async () => {
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  await screen.findByRole("button", { name: /local/ })
  await user.click(
    screen.getByRole("combobox", { name: "Skill workspace scope" })
  )
  await user.keyboard("{ArrowDown}{Enter}")
  await user.click(await screen.findByRole("button", { name: /local/ }))
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "skill.inventory.info",
      { scope: { workspace_id: "ws_local" }, name: "local" },
      false,
      "target",
      4,
      "run"
    )
  )
  expect(screen.getByText("Go owned fixture")).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Remove managed Skill" }))
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Cancel",
    })
  )
  expect(invoke.mock.calls.some(([name]) => name === "skill.remove")).toBe(
    false
  )
  await user.click(screen.getByRole("button", { name: "Remove managed Skill" }))
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Confirm remove",
    })
  )
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "skill.remove",
      { scope: { workspace_id: "ws_local" }, name: "local" },
      true,
      "target",
      4,
      "run"
    )
  )
})

it("does not issue Skill calls without an authenticated runtime binding", () => {
  render(<DesktopSkillManager binding={{ ...binding, connected: false }} />)
  expect(
    screen.getByRole("button", { name: "Review installation" })
  ).toBeDisabled()
  expect(invoke).not.toHaveBeenCalled()
})
