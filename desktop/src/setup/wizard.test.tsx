import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  },
}))

vi.mock("../shell/app-icon", () => ({
  DesktopAppIcon: () => null,
}))

import { ThemeProvider } from "@/components/layout/theme-provider"
import type { SettingResult } from "@/lib/api-types"
import type {
  RuntimeSwitchResult,
  RuntimeTargetKind,
  RuntimeTargetsSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import {
  DesktopRuntimeClient,
  type DesktopRuntimeInvoke,
} from "@/runtime/runtime-client"

import type { DesktopSetupClient } from "./client"
import { defaultOnboardingState } from "./model"
import { configGroup } from "./model"
import type {
  LauncherOnboardingState,
  SetupExecutionResponse,
  SetupInventory,
  SetupStep,
  SetupVerificationResponse,
} from "./types"
import { DesktopSetupWizard } from "./wizard"

describe("DesktopSetupWizard", () => {
  beforeEach(() => vi.clearAllMocks())
  it("groups canonical configuration keys into smaller namespace pages", () => {
    expect(configGroup("http.mcp.port")).toBe("http.mcp")
    // Retired Admin keys are removed from the canonical inventory.
    expect(configGroup("telegram.enabled")).toBe("telegram.enabled")
    expect(configGroup("agent.default_backend")).toBe("agent.default_backend")
  })

  it("uses a controlled accessible ReUI stepper without bypassing setup navigation", async () => {
    const client = fixtureClient({
      kind: "wsl",
      platform: "linux",
      distribution: "Ubuntu-24.04",
      coreReady: true,
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    const nav = await screen.findByRole("tablist", { name: "Setup steps" })
    const tabs = within(nav).getAllByRole("tab")
    expect(tabs).toHaveLength(11)
    expect(tabs[0]).toHaveAttribute("aria-selected", "true")
    expect(tabs[1]).toBeDisabled()
    const panel = screen.getByRole("tabpanel")
    expect(panel).toHaveAttribute("aria-labelledby", tabs[0].id)
    expect(tabs[0]).toHaveAttribute("aria-controls", panel.id)

    await user.click(screen.getByRole("button", { name: /continue/i }))
    await waitFor(() =>
      expect(tabs[1]).toHaveAttribute("aria-selected", "true")
    )
    expect(tabs[0]).toBeEnabled()
    tabs[0].focus()
    await user.keyboard("{Enter}")
    await waitFor(() =>
      expect(tabs[0]).toHaveAttribute("aria-selected", "true")
    )
    expect(client.onboarding.last_step).toBe("welcome")
  })
  it.each([
    ["unavailable", "retry", "runtime_probe_unavailable"],
    ["incompatible", "update_required", "desktop_protocol_incompatible"],
    ["starting", "wait", "runtime_starting"],
    ["upgrading", "wait", "runtime_upgrading"],
  ] as const)(
    "blocks Continue for %s runtime targets and shows the canonical diagnostics",
    async (state, recovery, diagnostic) => {
      const client = fixtureClient({
        kind: "wsl",
        platform: "linux",
        distribution: "Ubuntu-24.04",
        targetState: state,
        recovery,
        diagnostic,
      })
      renderWizard(client, vi.fn())
      await screen.findByText("Choose a runtime target")
      expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled()
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          expect.stringContaining("Diagnostics: " + diagnostic),
          expect.objectContaining({ id: "desktop-setup-blocked-target" })
        )
      )
      expect(client.onboarding.last_step).toBe("welcome")
    }
  )

  it("allows missing and stopped runtime targets to stage setup before Apply", async () => {
    for (const state of ["missing", "stopped"] as const) {
      const client = fixtureClient({
        kind: "wsl",
        platform: "linux",
        distribution: "Ubuntu-24.04",
        targetState: state,
      })
      const user = userEvent.setup()
      const view = renderWizard(client, vi.fn())
      await screen.findByText("Choose a runtime target")
      expect(screen.getByRole("button", { name: /continue/i })).toBeEnabled()
      await clickContinue(user)
      expect(client.executeCalls).toHaveLength(0)
      view.unmount()
    }
  })

  it("blocks a runtime ownership conflict even when state is ready", async () => {
    const client = fixtureClient({
      kind: "wsl",
      platform: "linux",
      distribution: "Ubuntu-24.04",
      coreReady: true,
      ownershipConflict: true,
    })
    renderWizard(client, vi.fn())
    await screen.findByText("Choose a runtime target")
    expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled()
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("owned by a different process"),
        expect.objectContaining({ id: "desktop-setup-blocked-target" })
      )
    )
  })

  it("completes fresh native Windows required setup and verifies before finish", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
    })
    const boundSessions: Array<{
      targetId: string
      generation?: number
      runId?: string
    }> = []
    const protectedCalls: Array<{
      operation: string
      target?: string
      generation?: number
      run?: string
    }> = []
    const invoke: DesktopRuntimeInvoke = async (
      operation,
      _input,
      _confirmed,
      target,
      generation,
      run
    ) => {
      protectedCalls.push({ operation, target, generation, run })
      return structuredClone(client.settingItems[0]) as never
    }
    const originalWrite = client.setSetting.bind(client)
    client.withRuntimeSession = (binding) => {
      boundSessions.push(binding)
      const runtime = new DesktopRuntimeClient(invoke, binding)
      return {
        ...client,
        setSetting: async (key, value, options) => {
          await runtime.setSetting(key, value, options)
          return originalWrite(key, value, options)
        },
      }
    }
    const user = userEvent.setup()
    const onComplete = vi.fn()

    renderWizard(client, onComplete)
    await screen.findByText("Choose a runtime target")
    expect(screen.getByText("0%")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Back" })
    ).not.toBeInTheDocument()
    await clickContinue(user)
    expect(await screen.findByText("System target")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument()
    expect(screen.getByText("10%")).toBeInTheDocument()
    await clickContinue(user)
    expect(screen.getByText("20%")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Back" }))
    expect(screen.getByText("20%")).toBeInTheDocument()
    await clickContinue(user)
    expect(screen.getByText("20%")).toBeInTheDocument()

    expect(await screen.findByText("CodeMCP runtime")).toBeInTheDocument()
    expect(await screen.findByText("MCP HTTP port")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: /^Set up$/i })
    ).not.toBeInTheDocument()
    expect(client.executeCalls).toHaveLength(0)
    await user.clear(screen.getByRole("textbox"))
    await user.type(screen.getByRole("textbox"), "40125")
    await user.click(screen.getByRole("button", { name: "Stage change" }))
    expect(screen.getByText("Pending apply")).toBeInTheDocument()
    expect(client.setCalls).toHaveLength(0)
    // Navigating away from the extracted runtime step must retain deferred
    // changes inside the wizard's single setup controller.
    await user.click(screen.getByRole("button", { name: "Back" }))
    expect(await screen.findByText("System target")).toBeInTheDocument()
    await clickContinue(user)
    expect(await screen.findByText("Pending apply")).toBeInTheDocument()
    expect(client.setCalls).toHaveLength(0)
    await clickContinue(user)

    expect(await screen.findByText("MCP config reads")).toBeInTheDocument()
    await clickContinue(user)
    expect(
      await screen.findByText("Executable search paths")
    ).toBeInTheDocument()
    await clickContinue(user)
    await user.click(screen.getByRole("button", { name: "Skip for now" }))
    await user.click(screen.getByRole("button", { name: "Skip for now" }))
    expect(await screen.findByText("Browser integration")).toBeInTheDocument()
    await clickContinue(user)
    expect(await screen.findByText("Secure tunnel")).toBeInTheDocument()
    await clickContinue(user)

    expect(await screen.findByText("Desktop preferences")).toBeInTheDocument()
    expect(client.executeCalls).toHaveLength(0)
    expect(client.setCalls).toHaveLength(0)
    await user.click(screen.getByRole("button", { name: "Apply setup" }))

    expect(
      await screen.findByText("Ready to enter Desktop")
    ).toBeInTheDocument()
    expect(screen.getByText("100%")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Back" })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Enter Desktop" }))
    expect(onComplete).toHaveBeenCalledOnce()
    expect(client.executeCalls).toEqual([
      { targetId: client.target.target_id, stepId: "core.runtime" },
    ])
    expect(client.verifyCalls.at(-1)).toEqual({
      targetId: client.target.target_id,
      stepId: "core.runtime",
    })
    expect(client.activateCalls).toEqual([client.target.target_id])
    expect(boundSessions).toEqual([
      {
        targetId: client.target.target_id,
        generation: 1,
        runId: "run_fixture",
      },
    ])
    expect(client.setCalls).toEqual([{ key: "http.mcp.port", value: "40125" }])
    expect(protectedCalls).toEqual([
      {
        operation: "config.set",
        target: client.target.target_id,
        generation: 1,
        run: "run_fixture",
      },
    ])
    expect(client.onboarding.completed).toBe(true)
    expect(client.onboarding.completion_version).toBe(1)
  })

  it("runs the same required workflow inside a WSL target", async () => {
    const client = fixtureClient({
      kind: "wsl",
      platform: "linux",
      distribution: "Ubuntu",
    })
    const user = userEvent.setup()

    renderWizard(client, vi.fn())
    await screen.findByText("Choose a runtime target")
    await clickContinue(user)
    expect(await screen.findByText("Ubuntu")).toBeInTheDocument()
    await clickContinue(user)
    await screen.findByText("MCP HTTP port")
    expect(client.executeCalls).toHaveLength(0)
  })

  it("reuses an existing ready installation without executing setup again", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      existing: true,
    })
    const user = userEvent.setup()

    renderWizard(client, vi.fn())
    await screen.findByText("Choose a runtime target")
    await clickContinue(user)
    await clickContinue(user)

    expect(await screen.findByText("CodeMCP runtime")).toBeInTheDocument()
    expect(screen.getAllByText("Existing").length).toBeGreaterThan(0)
    expect(await screen.findByText("MCP HTTP port")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: /^Set up$/i })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /continue/i })).toBeEnabled()
    expect(client.executeCalls).toHaveLength(0)
  })

  it("keeps optional skip neutral without changing canonical readiness", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "integrations",
    })
    const user = userEvent.setup()

    renderWizard(client, vi.fn())
    const title = await screen.findByText("Cloudflare Quick Tunnel")
    const card = title.closest("[data-setup-step='integration.cf-tunnel']")
    expect(card).not.toBeNull()
    await user.click(
      within(card as HTMLElement).getByRole("button", { name: "Skip for now" })
    )

    await waitFor(() =>
      expect(client.onboarding.skipped_optional_ids).toContain(
        "integration.cf-tunnel"
      )
    )
    const step = client.inventory.steps.find(
      (item) => item.id === "integration.cf-tunnel"
    )
    expect(step).toMatchObject({ ready: false, state: "unconfigured" })
    expect(
      within(card as HTMLElement).getByText("Skipped for now")
    ).toBeInTheDocument()
    expect(
      within(card as HTMLElement).getByText("Not configured")
    ).toBeInTheDocument()
    expect(client.executeCalls).toHaveLength(0)
  })

  it("resumes at the persisted presentation step after restart", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "integrations",
    })

    renderWizard(client, vi.fn())

    expect(
      await screen.findByText("Cloudflare Quick Tunnel")
    ).toBeInTheDocument()
    expect(screen.getAllByText("Integrations").length).toBeGreaterThan(0)
  })

  it("keeps Finish blocked when final canonical verification fails", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "preferences",
      verifyRequired: false,
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())

    await screen.findByText("Desktop preferences")
    await user.click(screen.getByRole("button", { name: "Apply setup" }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "CodeMCP runtime is not ready yet",
        expect.objectContaining({ id: "desktop-setup-wizard-error" })
      )
    )
    expect(client.activateCalls).toHaveLength(0)
    expect(client.onboarding.completed).toBe(false)
  })

  it("fails closed when the canonical catalog introduces an unmapped scope", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "runtime",
      unknownSection: true,
    })

    renderWizard(client, vi.fn())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringMatching(/does not yet define a wizard scope for: future/),
        expect.objectContaining({ id: "desktop-setup-config-runtime" })
      )
    )
    expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled()
  })
})

function renderWizard(client: FixtureClient, onComplete: () => void) {
  return render(
    <ThemeProvider storageKey="codemcp-desktop-setup-test-theme">
      <DesktopSetupWizard client={client} onComplete={onComplete} />
    </ThemeProvider>
  )
}

async function clickContinue(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /continue/i }))
}

type FixtureOptions = {
  kind: RuntimeTargetKind
  platform: string
  distribution?: string
  coreReady?: boolean
  existing?: boolean
  lastStep?: LauncherOnboardingState["last_step"]
  verifyRequired?: boolean
  unknownSection?: boolean
  targetState?: RuntimeTargetView["state"]
  recovery?: RuntimeTargetView["recovery"]
  diagnostic?: string
  ownershipConflict?: boolean
}

type FixtureClient = DesktopSetupClient & {
  target: RuntimeTargetView
  inventory: SetupInventory
  onboarding: LauncherOnboardingState
  executeCalls: Array<{ targetId: string; stepId: string }>
  verifyCalls: Array<{ targetId: string; stepId: string }>
  activateCalls: string[]
  setCalls: Array<{ key: string; value: string }>
  settingItems: SettingResult[]
}

function fixtureClient(options: FixtureOptions): FixtureClient {
  const target = targetFixture(options)
  const settingItems = configSettingsFixture()
  if (options.unknownSection) {
    settingItems.push(setting("future", "future.setting", "Future setting"))
  }
  const inventory: SetupInventory = {
    target_id: target.target_id,
    target_kind: target.kind,
    platform: target.platform,
    arch: target.arch,
    distribution: target.distribution,
    config_root_id: target.config_root_id,
    settings: structuredClone(settingItems),
    steps: [
      coreStep(Boolean(options.coreReady), Boolean(options.existing)),
      integrationStep("integration.rtk", "RTK", "recommended"),
      integrationStep("integration.codegraph", "CodeGraph", "recommended"),
      integrationStep(
        "integration.cf-tunnel",
        "Cloudflare Quick Tunnel",
        "optional"
      ),
    ],
  }
  const onboarding: LauncherOnboardingState = {
    ...defaultOnboardingState(),
    selected_target_id: target.target_id,
    last_step: options.lastStep ?? "welcome",
    completed_ui_steps:
      options.lastStep === "preferences"
        ? ["runtime", "access", "shell", "integrations", "tunnel"]
        : [],
  }
  const executeCalls: Array<{ targetId: string; stepId: string }> = []
  const verifyCalls: Array<{ targetId: string; stepId: string }> = []
  const activateCalls: string[] = []
  const setCalls: Array<{ key: string; value: string }> = []

  const client: FixtureClient = {
    target,
    inventory,
    onboarding,
    executeCalls,
    verifyCalls,
    activateCalls,
    setCalls,
    settingItems,
    async targets() {
      return targetSnapshot(target)
    },
    async inspect(targetId) {
      expect(targetId).toBe(target.target_id)
      return structuredClone(inventory)
    },
    async execute(targetId, stepId) {
      executeCalls.push({ targetId, stepId })
      const step = inventory.steps.find((item) => item.id === stepId)
      if (!step) throw new Error("unknown setup step")
      setStepReady(step)
      if (stepId === "core.runtime") {
        target.state = "ready"
        target.running = true
        target.configured = true
      }
      return {
        target_id: targetId,
        execution: {
          step: structuredClone(step),
          progress: [
            {
              sequence: 1,
              step_id: stepId,
              phase: "execute",
              state: "completed",
              message: "Setup completed",
              terminal: true,
            },
          ],
          succeeded: true,
        },
      } satisfies SetupExecutionResponse
    },
    async verify(targetId, stepId) {
      verifyCalls.push({ targetId, stepId })
      const step = inventory.steps.find((item) => item.id === stepId)
      if (!step) throw new Error("unknown setup step")
      const verified =
        step.importance === "required" && options.verifyRequired === false
          ? false
          : step.ready
      if (!verified && step.importance === "required") {
        step.ready = false
        step.state = "needs_action"
      }
      return {
        target_id: targetId,
        verification: { step: structuredClone(step), verified },
      } satisfies SetupVerificationResponse
    },
    async readOnboarding() {
      return structuredClone(client.onboarding)
    },
    async saveOnboarding(next) {
      client.onboarding = {
        ...structuredClone(next),
        schema_version: 1,
        completion_version: next.completed ? 1 : 0,
      }
      return structuredClone(client.onboarding)
    },
    async activateTarget(targetId) {
      activateCalls.push(targetId)
      target.active = true
      target.selected = true
      return {
        target: structuredClone(target),
        connection: connectedSnapshot(target.target_id),
        workspace_selection_cleared: true,
        surface_rebind_required: false,
        switch_generation: 1,
      } satisfies RuntimeSwitchResult
    },
    async settings() {
      return structuredClone(client.settingItems)
    },
    async setSetting(key, value) {
      setCalls.push({ key, value })
      const item = client.settingItems.find(
        (candidate) => candidate.Spec.Key === key
      )
      if (!item) throw new Error("unknown setting")
      item.Value = value
      return structuredClone(item)
    },
  }
  return client
}

function configSettingsFixture(): SettingResult[] {
  return [
    setting("runtime", "http.mcp.port", "MCP HTTP port"),
    setting("access", "permissions.mcp_config_read", "MCP config reads"),
    setting("shell", "shell.path", "Executable search paths"),
    setting(
      "integrations",
      "integrations.browser.enabled",
      "Browser integration"
    ),
    setting("tunnel", "tunnel.enabled", "Secure tunnel"),
  ]
}

function setting(section: string, key: string, label: string): SettingResult {
  return {
    Spec: {
      Key: key,
      Label: label,
      Section: section,
      Description: "Canonical setting fixture",
      Kind: "string",
      Editable: true,
      Sensitive: false,
      Writable: true,
      Secret: false,
      Clearable: false,
    },
    Value: "fixture",
    RuntimeReloaded: false,
  }
}

function targetFixture(options: FixtureOptions): RuntimeTargetView {
  return {
    target_id:
      options.kind === "wsl"
        ? "target_1111111111111111"
        : "target_0123456789abcdef",
    kind: options.kind,
    name:
      options.kind === "wsl"
        ? "WSL " + (options.distribution ?? "Linux")
        : "Native CodeMCP",
    distribution: options.distribution,
    platform: options.platform,
    arch: "amd64",
    runtime_version: "0.3.3",
    protocol_version: 1,
    config_root_id:
      options.kind === "wsl"
        ? "target_1111111111111111"
        : "target_0123456789abcdef",
    binary_installed: true,
    configured: Boolean(options.coreReady),
    running: Boolean(options.coreReady),
    managed: true,
    ownership_conflict: Boolean(options.ownershipConflict),
    state: options.targetState ?? (options.coreReady ? "ready" : "stopped"),
    recovery:
      options.recovery ?? (options.coreReady ? "none" : "start_required"),
    degraded: false,
    lifecycle_operations: ["runtime.up"],
    readiness: [],
    diagnostics: options.diagnostic
      ? [{ code: options.diagnostic, retryable: true }]
      : [],
    selected: false,
    active: false,
  }
}

function targetSnapshot(target: RuntimeTargetView): RuntimeTargetsSnapshot {
  return {
    targets: [structuredClone(target)],
    issues: [],
    selected: target.selected
      ? {
          kind: target.kind,
          distribution: target.distribution,
          target_id: target.target_id,
        }
      : undefined,
    active_target_id: target.active ? target.target_id : undefined,
    connection: target.active
      ? connectedSnapshot(target.target_id)
      : disconnectedSnapshot(),
    switch_generation: target.active ? 1 : 0,
  }
}

function connectedSnapshot(targetId: string) {
  return {
    phase: "connected" as const,
    target_id: targetId,
    run_id: "run_fixture",
    control_connected: true,
    stream_connected: true,
    reconnect_attempt: 0,
    runtime_replacements: 0,
  }
}

function disconnectedSnapshot() {
  return {
    phase: "disconnected" as const,
    control_connected: false,
    stream_connected: false,
    reconnect_attempt: 0,
    runtime_replacements: 0,
  }
}

function coreStep(ready: boolean, existing: boolean): SetupStep {
  return {
    id: "core.runtime",
    title: "CodeMCP runtime",
    importance: "required",
    state: ready ? "ready" : "needs_action",
    configured: ready,
    ready,
    existing,
    prerequisites: [],
    actions: ready ? ["verify"] : ["execute", "verify"],
    retryable: !ready,
    idempotent: true,
    requires_user_interaction: false,
    components: [
      component("system", true, "Managed user service supported"),
      component(
        "installation",
        ready || existing,
        existing ? "Existing installation" : "Installation required"
      ),
      component(
        "configuration",
        ready,
        ready ? "Existing configuration" : "Configuration required"
      ),
      component("migration", true, "No predecessor state"),
      component(
        "runtime",
        ready,
        ready ? "Runtime running" : "Runtime not running"
      ),
    ],
    diagnostics: [],
  }
}

function component(id: string, ready: boolean, detail: string) {
  return {
    id,
    state: ready ? ("ready" as const) : ("needs_action" as const),
    configured: ready,
    ready,
    existing: ready,
    detail,
  }
}

function integrationStep(
  id: string,
  title: string,
  importance: "recommended" | "optional"
): SetupStep {
  return {
    id,
    title,
    importance,
    state: "unconfigured",
    configured: false,
    ready: false,
    existing: false,
    prerequisites: ["core.runtime"],
    actions: ["execute", "verify"],
    retryable: false,
    idempotent: true,
    requires_user_interaction: false,
    components: [],
    diagnostics: [],
  }
}

function setStepReady(step: SetupStep) {
  step.state = "ready"
  step.ready = true
  step.configured = true
  step.existing = true
  step.retryable = false
  step.actions = ["verify"]
  step.components = step.components.map((item) => ({
    ...item,
    state: "ready",
    ready: true,
    configured: true,
    existing: true,
  }))
}
