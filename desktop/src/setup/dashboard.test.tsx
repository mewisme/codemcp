import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopSetupClient } from "./client"
import { useDesktopSetupController } from "./controller"
import { DesktopSetupDashboard } from "./dashboard"
import { defaultOnboardingState } from "./model"
import { SetupStepCard } from "./step-card"
import type { SetupStep } from "./types"

vi.mock("./controller", () => ({
  useDesktopSetupController: vi.fn(),
}))
vi.mock("./use-setup-error-toast", () => ({
  useSetupErrorToast: vi.fn(),
}))
vi.mock("../shell/use-status-toast", () => ({
  useStatusToast: vi.fn(),
}))
vi.mock("./config-scope", () => ({
  ConfigScopeStep: () => null,
}))

const client = {} as DesktopSetupClient

function step(
  id: string,
  importance: SetupStep["importance"],
  ready = false
): SetupStep {
  return {
    id,
    title: id,
    importance,
    state: ready ? "ready" : "needs_action",
    ready,
    configured: ready,
    existing: false,
    prerequisites: [],
    actions: ["execute", "verify"],
    retryable: false,
    idempotent: true,
    requires_user_interaction: false,
    components: [],
    diagnostics: [],
  }
}

function mockSetup(steps: SetupStep[]) {
  const executeStep = vi.fn().mockResolvedValue(true)
  const verifyStep = vi.fn().mockResolvedValue(true)
  const skip = vi.fn().mockResolvedValue(undefined)
  vi.mocked(useDesktopSetupController).mockReturnValue({
    onboarding: {
      ...defaultOnboardingState(),
      selected_target_id: "target-1",
    },
    targets: [],
    inventory: {
      target_id: "target-1",
      target_kind: "native_windows",
      platform: "windows",
      arch: "amd64",
      config_root_id: "target-1",
      steps,
    },
    progress: [],
    settings: [],
    loading: false,
    busy: "",
    error: "",
    settingsLoading: false,
    settingsError: "",
    settingBusy: "",
    refresh: vi.fn(),
    selectTarget: vi.fn(),
    executeStep,
    verifyStep,
    skip,
  } as unknown as ReturnType<typeof useDesktopSetupController>)
  return { executeStep, verifyStep, skip }
}

function stepIds(element: Element) {
  return Array.from(element.querySelectorAll("[data-setup-step]"), (card) =>
    card.getAttribute("data-setup-step")
  )
}

describe("DesktopSetupDashboard readiness checklist", () => {
  beforeEach(() => vi.clearAllMocks())

  it("groups interleaved steps by canonical importance in two independent, accessible stacks", async () => {
    const actions = mockSetup([
      step("extension.optional-first", "optional", true),
      step("core.required-one", "required"),
      step("extension.recommended", "recommended"),
      step("core.required-two", "required", true),
      step("extension.optional-last", "optional"),
    ])
    const user = userEvent.setup()
    const { container } = render(<DesktopSetupDashboard client={client} />)

    const required = screen.getByRole("group", { name: "Required checks" })
    const supporting = screen.getByRole("group", {
      name: "Recommended and optional checks",
    })
    const grid = container.querySelector("[data-setup-step-columns]")
    expect(grid).toHaveClass("grid", "xl:grid-cols-2")
    expect(grid).not.toHaveClass("grid-cols-2")
    expect(required).toHaveClass("flex", "flex-col", "gap-3")
    expect(supporting).toHaveClass("flex", "flex-col", "gap-3")
    expect(grid?.children).toHaveLength(2)
    expect(stepIds(required)).toEqual([
      "core.required-one",
      "core.required-two",
    ])
    expect(stepIds(supporting)).toEqual([
      "extension.optional-first",
      "extension.recommended",
      "extension.optional-last",
    ])
    // Required cards are first in DOM order for keyboard and screen-reader flow.
    expect(stepIds(grid!)).toEqual([
      "core.required-one",
      "core.required-two",
      "extension.optional-first",
      "extension.recommended",
      "extension.optional-last",
    ])
    expect(screen.getByText("50%")).toBeInTheDocument()
    expect(screen.getByText("Required setup incomplete")).toBeInTheDocument()

    await user.click(within(required).getByRole("button", { name: "Set up" }))
    await user.click(
      within(required).getAllByRole("button", { name: "Verify" })[1]
    )
    await user.click(
      within(supporting).getAllByRole("button", { name: "Skip for now" })[0]
    )
    expect(actions.executeStep).toHaveBeenCalledWith("core.required-one")
    expect(actions.verifyStep).toHaveBeenCalledWith("core.required-two")
    expect(actions.skip).toHaveBeenCalledWith("extension.recommended")
  })

  it("uses a single full-width stack when inventory has only one importance group", () => {
    mockSetup([
      step("plugin.optional", "optional"),
      step("plugin.recommended", "recommended"),
    ])
    const { container, rerender } = render(
      <DesktopSetupDashboard client={client} />
    )
    const grid = container.querySelector("[data-setup-step-columns]")
    expect(grid).not.toHaveClass("xl:grid-cols-2")
    expect(screen.queryByRole("group", { name: "Required checks" })).toBeNull()
    expect(stepIds(grid!)).toEqual(["plugin.optional", "plugin.recommended"])
    expect(screen.getByText("0%")).toBeInTheDocument()

    mockSetup([step("core.required", "required", true)])
    rerender(<DesktopSetupDashboard client={client} />)
    expect(grid).not.toHaveClass("xl:grid-cols-2")
    expect(
      screen.queryByRole("group", { name: "Recommended and optional checks" })
    ).toBeNull()
    expect(stepIds(grid!)).toEqual(["core.required"])
    expect(screen.getByText("100%")).toBeInTheDocument()
    expect(screen.getByText("Required setup ready")).toBeInTheDocument()
  })
})

describe("SetupStepCard compact content", () => {
  it("keeps long headings, component details and progress available instead of truncating them", () => {
    const item = step("core.long", "required")
    item.title =
      "A setup requirement with a significantly longer title than the narrow column"
    item.components = [
      {
        id: "long_component_identifier",
        state: "needs_action",
        configured: false,
        ready: false,
        existing: false,
        detail: "Averylongunbrokendiagnosticvalue1234567890000000000000000",
      },
    ]
    const { container } = render(
      <SetupStepCard
        step={item}
        progress={[
          {
            sequence: 1,
            step_id: item.id,
            state: "running",
            phase: "execute",
            message: "Averylongunbrokenprogressvalue12345678900000000000",
          },
        ]}
      />
    )
    const title = screen.getByText(item.title)
    expect(title).not.toHaveClass("truncate")
    expect(title).toHaveClass("[overflow-wrap:anywhere]")
    const description = container.querySelector("[data-slot=item-description]")
    expect(description).toHaveClass("line-clamp-none")
    expect(screen.getByText(item.components[0].detail!)).toBeInTheDocument()
    expect(screen.getByText(/Averylongunbrokenprogressvalue/)).toHaveClass(
      "[overflow-wrap:anywhere]"
    )
  })
})
