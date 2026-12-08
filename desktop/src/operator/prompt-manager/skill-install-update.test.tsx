import { render, screen, waitFor } from "@testing-library/react"
import userEvent, { type UserEvent } from "@testing-library/user-event"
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
const managed = {
  name: "desk-review",
  description: "Managed skill",
  source: ".cm",
  path: "/isolated/.cm/skills/desk-review/SKILL.md",
  scope: "global",
  managed: true,
  read_only: false,
  github: { source: "github:owner/skills", revision: "a".repeat(40) },
}
type Entry = { name: string; [key: string]: unknown }
let inventory: Entry[]

function mutationCalls(name: string) {
  return invoke.mock.calls.filter(([operation]) => operation === name)
}

beforeEach(() => {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
  Element.prototype.scrollIntoView = () => {}
  inventory = [managed]
  invoke.mockReset()
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list") return []
    if (operation === "skill.inventory.list")
      return { effective: true, skills: inventory }
    if (operation === "skill.inventory.info") return managed
    return {}
  })
})

async function fillInstallForm(user: UserEvent) {
  await user.type(screen.getByLabelText("GitHub source"), " owner/skills ")
  await user.type(screen.getByLabelText("Skill selector"), "desk-review")
  await user.click(screen.getByRole("button", { name: "Review installation" }))
}

it("installs only after explicit confirmation with the exact reviewed source, selector and scope", async () => {
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list") return []
    if (operation === "skill.inventory.list")
      return { effective: true, skills: [] }
    if (operation === "skill.install")
      return { skills: [{ name: "desk-review" }], revision: "b".repeat(40) }
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  expect(await screen.findByText("No Skills in this scope")).toBeInTheDocument()
  await fillInstallForm(user)
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(mutationCalls("skill.install")).toHaveLength(0)

  await user.click(screen.getByRole("button", { name: "Review installation" }))
  await user.click(screen.getByRole("button", { name: "Confirm install" }))
  await screen.findByText(/Go completed install/)
  expect(invoke).toHaveBeenCalledWith(
    "skill.install",
    {
      scope: { global: true },
      source: "owner/skills",
      skill: "desk-review",
    },
    true,
    "target-local",
    7,
    "run-local"
  )
  // The scope inventory is reloaded from Go after the mutation.
  expect(mutationCalls("skill.inventory.list").length).toBeGreaterThan(1)
})

it("shows Go's review-required denial verbatim and offers no client bypass", async () => {
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list") return []
    if (operation === "skill.inventory.list")
      return { effective: true, skills: [] }
    if (operation === "skill.install")
      throw new Error("skill security risk review is required")
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  await screen.findByText("No Skills in this scope")
  await fillInstallForm(user)
  await user.click(screen.getByRole("button", { name: "Confirm install" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "skill security risk review is required"
  )
  const input: unknown = mutationCalls("skill.install")[0][1]
  expect(Object.keys(input as Record<string, unknown>).sort()).toEqual([
    "scope",
    "skill",
    "source",
  ])
})

it("does not report success when Go acknowledges an install without the selected skill", async () => {
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list") return []
    if (operation === "skill.inventory.list")
      return { effective: true, skills: [] }
    if (operation === "skill.install")
      return { skills: [{ name: "another-skill" }], revision: "c".repeat(40) }
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  await screen.findByText("No Skills in this scope")
  await fillInstallForm(user)
  await user.click(screen.getByRole("button", { name: "Confirm install" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Go did not confirm installation of the selected Skill"
  )
  expect(screen.queryByText(/Go completed install/)).not.toBeInTheDocument()
})

it("updates a writable managed skill after confirmation and surfaces local-drift conflicts from Go", async () => {
  let attempts = 0
  invoke.mockImplementation(async (operation) => {
    if (operation === "workspace.list") return []
    if (operation === "skill.inventory.list")
      return { effective: true, skills: inventory }
    if (operation === "skill.inventory.info") return managed
    if (operation === "skill.update") {
      attempts += 1
      if (attempts === 1) throw new Error("skill has local modifications")
      return {
        skills: [
          { name: "desk-review", changed: true, revision: "d".repeat(40) },
        ],
      }
    }
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  await user.click(await screen.findByRole("button", { name: /desk-review/ }))
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Update managed Skill" })
    ).toBeEnabled()
  )
  await user.click(screen.getByRole("button", { name: "Update managed Skill" }))
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(mutationCalls("skill.update")).toHaveLength(0)

  await user.click(screen.getByRole("button", { name: "Update managed Skill" }))
  await user.click(screen.getByRole("button", { name: "Confirm update" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "skill has local modifications"
  )
  expect(invoke).toHaveBeenCalledWith(
    "skill.update",
    { scope: { global: true }, name: "desk-review" },
    true,
    "target-local",
    7,
    "run-local"
  )

  await user.click(screen.getByRole("button", { name: "Update managed Skill" }))
  await user.click(screen.getByRole("button", { name: "Confirm update" }))
  await screen.findByText(/Go completed update/)
})

it("never offers update for unmanaged or read-only skills", async () => {
  inventory = [
    { ...managed, name: "authored", managed: false, github: undefined },
    { ...managed, name: "inherited", read_only: true },
  ]
  invoke.mockImplementation(async (operation, input) => {
    if (operation === "workspace.list") return []
    if (operation === "skill.inventory.list")
      return { effective: true, skills: inventory }
    if (operation === "skill.inventory.info")
      return inventory.find(
        (item) => item.name === (input as { name: string }).name
      )
    return {}
  })
  const user = userEvent.setup()
  render(<DesktopSkillManager binding={binding} />)
  for (const name of ["authored", "inherited"]) {
    await user.click(
      await screen.findByRole("button", { name: new RegExp(name) })
    )
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { level: 3, name })
      ).toBeInTheDocument()
    )
    expect(
      screen.getByRole("button", { name: "Update managed Skill" })
    ).toBeDisabled()
  }
  expect(mutationCalls("skill.update")).toHaveLength(0)
})
