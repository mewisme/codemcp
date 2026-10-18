import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { DesktopSkillManager } from "./skills"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  targetId: "target-local",
  generation: 7,
  runId: "run-local",
  connected: true,
}
const fixture = {
  name: "local-fixture",
  description: "Local workspace skill",
  source: "native",
  path: "/isolated/.cm/skills/local-fixture/SKILL.md",
  scope: "workspace",
  managed: false,
  read_only: false,
}

beforeEach(() => {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
  Element.prototype.scrollIntoView = () => {}
  invoke.mockReset()
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list")
      return [{ id: "ws_isolated", path: "/isolated" }]
    if (operation === "skill.inventory.list")
      return { effective: true, skills: [fixture] }
    if (operation === "skill.inventory.info")
      return { ...fixture, description: "Go verified local skill" }
    return {}
  })
})

it("loads skill.inventory.info through the authenticated selected workspace and respects unmanaged action permissions", async () => {
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  await screen.findByRole("button", { name: /local-fixture/ })
  await user.click(
    screen.getByRole("combobox", { name: "Skill workspace scope" })
  )
  await user.keyboard("{ArrowDown}{Enter}")
  await user.click(await screen.findByRole("button", { name: /local-fixture/ }))
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "skill.inventory.info",
      { scope: { workspace_id: "ws_isolated" }, name: "local-fixture" },
      false,
      "target-local",
      7,
      "run-local"
    )
  )
  expect(screen.getByText("Go verified local skill")).toBeInTheDocument()
  expect(
    screen.getByRole("button", { name: "Remove managed Skill" })
  ).toBeDisabled()
  expect(
    invoke.mock.calls.some(([operation]) => operation === "skill.remove")
  ).toBe(false)
})

it("does not grant removal when Go rejects inspection or the runtime binding is missing", async () => {
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list")
      return [{ id: "ws_isolated", path: "/isolated" }]
    if (operation === "skill.inventory.list")
      return { effective: true, skills: [fixture] }
    if (operation === "skill.inventory.info")
      throw new Error("Go denied skill inspection")
    return {}
  })
  const user = userEvent.setup()
  const { unmount } = render(<DesktopSkillManager binding={binding} />)
  await user.click(await screen.findByRole("button", { name: /local-fixture/ }))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Go denied skill inspection"
  )
  expect(
    screen.getByRole("button", { name: "Remove managed Skill" })
  ).toBeDisabled()
  expect(
    invoke.mock.calls.some(([operation]) => operation === "skill.remove")
  ).toBe(false)
  unmount()
  invoke.mockReset()
  render(<DesktopSkillManager binding={{ ...binding, connected: false }} />)
  expect(
    screen.getByRole("button", { name: "Review installation" })
  ).toBeDisabled()
  expect(invoke).not.toHaveBeenCalled()
})

it("sends skill.remove only after explicit human confirmation and surfaces Go denial", async () => {
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list")
      return [{ id: "ws_isolated", path: "/isolated" }]
    if (operation === "skill.inventory.list")
      return { effective: true, skills: [{ ...fixture, managed: true }] }
    if (operation === "skill.inventory.info")
      return { ...fixture, managed: true }
    if (operation === "skill.remove")
      throw new Error("Go denied scoped removal")
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  await screen.findByRole("button", { name: /local-fixture/ })
  await user.click(
    screen.getByRole("combobox", { name: "Skill workspace scope" })
  )
  await user.keyboard("{ArrowDown}{Enter}")
  await user.click(await screen.findByRole("button", { name: /local-fixture/ }))
  await user.click(screen.getByRole("button", { name: "Remove managed Skill" }))
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Cancel",
    })
  )
  expect(
    invoke.mock.calls.some(([operation]) => operation === "skill.remove")
  ).toBe(false)
  await user.click(screen.getByRole("button", { name: "Remove managed Skill" }))
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Confirm remove",
    })
  )
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "skill.remove",
      { scope: { workspace_id: "ws_isolated" }, name: "local-fixture" },
      true,
      "target-local",
      7,
      "run-local"
    )
  )
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Go denied scoped removal"
  )
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
})
