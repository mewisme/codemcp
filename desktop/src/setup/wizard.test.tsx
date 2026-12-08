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

  it("groups settings and presents four accessible stages, preserving first-run gating", async () => {
    expect(configGroup("transports.http.mcp.port")).toBe("transports.http")
    const client = fixtureClient({
      kind: "wsl",
      platform: "linux",
      coreReady: true,
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    const nav = await screen.findByRole("tablist", { name: "Setup steps" })
    const tabs = within(nav).getAllByRole("tab")
    expect(tabs).toHaveLength(4)
    for (const name of [
      "Environment",
      "Core Runtime",
      "Optional Capabilities",
      "Review & Apply",
    ])
      expect(within(nav).getByText(name)).toBeInTheDocument()
    expect(tabs[1]).toBeDisabled()
    expect(tabs[0]).toHaveAttribute(
      "aria-controls",
      screen.getByRole("tabpanel").id
    )
    await clickContinue(user)
    await waitFor(() => expect(client.onboarding.last_step).toBe("runtime"))
    await user.click(screen.getByRole("button", { name: "Back" }))
    await waitFor(() => expect(client.onboarding.last_step).toBe("welcome"))
    expect(client.executeCalls).toHaveLength(0)
  })

  it.each(["unavailable", "incompatible", "starting", "upgrading"] as const)(
    "blocks first-run navigation for %s targets",
    async (state) => {
      const client = fixtureClient({
        kind: "wsl",
        platform: "linux",
        targetState: state,
      })
      renderWizard(client, vi.fn())
      await screen.findByText("Choose a runtime target")
      expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled()
    }
  )

  it("blocks ownership conflicts even when the target is ready", async () => {
    const client = fixtureClient({
      kind: "wsl",
      platform: "linux",
      coreReady: true,
      ownershipConflict: true,
    })
    renderWizard(client, vi.fn())
    await screen.findByText("Choose a runtime target")
    expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled()
  })

  it.each(["missing", "stopped"] as const)(
    "allows a %s target through pre-apply stages",
    async (state) => {
      const client = fixtureClient({
        kind: "wsl",
        platform: "linux",
        targetState: state,
      })
      const user = userEvent.setup()
      const view = renderWizard(client, vi.fn())
      await screen.findByText("Choose a runtime target")
      await clickContinue(user)
      expect(client.executeCalls).toHaveLength(0)
      view.unmount()
    }
  )

  it("verifies required Go runtime without optional inventory or catalog on first run", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
    })
    client.inventory.settings = undefined
    const settings = vi
      .spyOn(client, "settings")
      .mockRejectedValue(Error("catalog unavailable"))
    const user = userEvent.setup()
    const onComplete = vi.fn()
    renderWizard(client, onComplete)
    await screen.findByText("Choose a runtime target")
    await clickContinue(user)
    expect(await screen.findByText("CodeMCP runtime")).toBeInTheDocument()
    await clickContinue(user)
    expect(
      screen.getByText("Optional setup is not required")
    ).toBeInTheDocument()
    expect(
      screen.queryByText("Cloudflare Quick Tunnel")
    ).not.toBeInTheDocument()
    await clickContinue(user)
    expect(screen.getByText(/No optional changes staged/)).toBeInTheDocument()
    expect(client.executeCalls).toHaveLength(0)
    await user.click(screen.getByRole("button", { name: "Apply setup" }))
    await screen.findByText("Ready to enter Desktop")
    expect(settings).not.toHaveBeenCalled()
    expect(client.executeCalls).toEqual([
      { targetId: client.target.target_id, stepId: "core.runtime" },
    ])
    expect(client.verifyCalls).toContainEqual({
      targetId: client.target.target_id,
      stepId: "core.runtime",
    })
    expect(client.activateCalls).toEqual([client.target.target_id])
    expect(client.onboarding).toMatchObject({
      completed: true,
      completion_version: 1,
      last_step: "finish",
    })
    await user.click(screen.getByRole("button", { name: "Enter Desktop" }))
    expect(onComplete).toHaveBeenCalledOnce()
  })

  it("reuses an existing required runtime, verifying without reinstall", async () => {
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
    await clickContinue(user)
    await user.click(screen.getByRole("button", { name: "Apply setup" }))
    await screen.findByText("Ready to enter Desktop")
    expect(client.executeCalls).toHaveLength(0)
    expect(client.verifyCalls).toHaveLength(1)
  })

  it("supports WSL Go verification on the same flow", async () => {
    const client = fixtureClient({
      kind: "wsl",
      platform: "linux",
      distribution: "Ubuntu",
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    await screen.findByText("Choose a runtime target")
    await clickContinue(user)
    await clickContinue(user)
    await clickContinue(user)
    await user.click(screen.getByRole("button", { name: "Apply setup" }))
    await screen.findByText("Ready to enter Desktop")
    expect(client.executeCalls[0]?.stepId).toBe("core.runtime")
  })

  it("reveals optional inventory only on demand and persists skips without executing", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "integrations",
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    await screen.findByText("Optional setup is not required")
    expect(
      screen.queryByText("Cloudflare Quick Tunnel")
    ).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Browse optional capabilities" })
    )
    const card = (await screen.findByText("Cloudflare Quick Tunnel")).closest(
      "[data-setup-step='integration.cf-tunnel']"
    )
    expect(card).not.toBeNull()
    await user.click(
      within(card as HTMLElement).getByRole("button", { name: "Skip for now" })
    )
    await waitFor(() =>
      expect(client.onboarding.skipped_optional_ids).toContain(
        "integration.cf-tunnel"
      )
    )
    expect(client.executeCalls).toHaveLength(0)
  })

  it("stages advanced settings on demand and applies through exact target/run session fencing", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "integrations",
    })
    const bindings: Array<{
      targetId: string
      generation?: number
      runId?: string
    }> = []
    const calls: Array<{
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
      calls.push({ operation, target, generation, run })
      return { exists: true, format: "json", file: "config.json", revision: 3 } as never
    }
    const mutations: Array<{ binding: unknown; input: unknown }> = []
    const write = client.setSetting.bind(client)
    client.withRuntimeSession = (binding) => {
      bindings.push(binding)
      const runtime = new DesktopRuntimeClient(
        invoke,
        binding,
        async (protectedBinding, input) => {
          mutations.push({ binding: protectedBinding, input })
          return {
            operation: "config.set",
            action: "set",
            settings: [],
            runtime_reloaded: false,
            runtime_sync_pending: false,
            secret_delivered: false,
          }
        }
      )
      return {
        ...client,
        setSetting: async (key, value, options) => {
          await runtime.setSetting(key, value, options)
          return write(key, value, options)
        },
      }
    }
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    await screen.findByText("Optional setup is not required")
    expect(screen.queryByText("CodeGraph enabled")).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Advanced configuration" })
    )
    await user.click(screen.getByRole("button", { name: "Next config group" }))
    expect(await screen.findByText("CodeGraph enabled")).toBeInTheDocument()
    await user.click(screen.getByRole("switch"))
    await user.click(screen.getByRole("button", { name: "Stage change" }))
    expect(screen.getByText("Pending apply")).toBeInTheDocument()
    expect(client.setCalls).toHaveLength(0)
    await clickContinue(user)
    expect(await screen.findByText("CodeGraph enabled")).toBeInTheDocument()
    expect(screen.getByText(/proposed value: true/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Apply setup" }))
    await screen.findByText("Ready to enter Desktop")
    expect(bindings).toEqual([
      {
        targetId: client.target.target_id,
        generation: 1,
        runId: "run_fixture",
      },
    ])
    expect(calls).toEqual([
      {
        operation: "config.path",
        target: client.target.target_id,
        generation: 1,
        run: "run_fixture",
      },
    ])
    expect(mutations).toEqual([
      {
        binding: {
          targetId: client.target.target_id,
          generation: 1,
          runId: "run_fixture",
        },
        input: {
          operation: "config.set",
          action: "set",
          key: "integrations.codegraph.enabled",
          value: "true",
          expected_revision: 3,
        },
      },
    ])
    expect(client.setCalls).toEqual([
      { key: "integrations.codegraph.enabled", value: "true" },
    ])
  })

  it("tolerates new catalog scopes if no setting edit was staged", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      unknownSection: true,
      lastStep: "integrations",
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    await screen.findByText("Optional setup is not required")
    await clickContinue(user)
    expect(screen.getByRole("button", { name: "Apply setup" })).toBeEnabled()
  })

  it.each([
    ["access", "Core Runtime"],
    ["shell", "Core Runtime"],
    ["chatgpt", "Optional Capabilities"],
    ["clients", "Optional Capabilities"],
    ["tunnel", "Optional Capabilities"],
    ["finish", "Review & Apply"],
  ] as const)(
    "resumes legacy %s at %s without rewriting persisted state",
    async (lastStep, title) => {
      const client = fixtureClient({
        kind: "native_windows",
        platform: "windows",
        coreReady: true,
        lastStep,
      })
      const save = vi.spyOn(client, "saveOnboarding")
      renderWizard(client, vi.fn())
      expect(
        await screen.findByRole("heading", { name: title })
      ).toBeInTheDocument()
      expect(client.onboarding.last_step).toBe(lastStep)
      expect(save).not.toHaveBeenCalled()
    }
  )

  it("blocks finish when Go required verification fails", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      lastStep: "preferences",
      verifyRequired: false,
    })
    const user = userEvent.setup()
    renderWizard(client, vi.fn())
    await screen.findByRole("button", { name: "Apply setup" })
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

  it("opens review without persisting navigation, resetting completion or switching targets", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      completed: true,
      lastStep: "finish",
    })
    const save = vi.spyOn(client, "saveOnboarding")
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWizard(client, vi.fn(), { onClose })
    expect(await screen.findByText("REVIEW EXISTING SETUP")).toBeInTheDocument()
    const tabs = within(
      screen.getByRole("tablist", { name: "Setup steps" })
    ).getAllByRole("tab")
    expect(tabs).toHaveLength(4)
    expect(tabs[0]).toBeEnabled()
    await user.click(tabs[0])
    expect(
      await screen.findByText("Choose a runtime target")
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    expect(client.activateCalls).toHaveLength(0)
    expect(client.onboarding).toMatchObject({
      completed: true,
      completion_version: 1,
      last_step: "finish",
    })
  })

  it("can explicitly Apply in review, preserving completion version", async () => {
    const client = fixtureClient({
      kind: "native_windows",
      platform: "windows",
      coreReady: true,
      completed: true,
      lastStep: "finish",
    })
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWizard(client, vi.fn(), { onClose, mode: "review" })
    expect(
      await screen.findByText("Choose a runtime target")
    ).toBeInTheDocument()
    const tabs = within(
      screen.getByRole("tablist", { name: "Setup steps" })
    ).getAllByRole("tab")
    await user.click(tabs[3])
    await screen.findByRole("button", { name: "Apply setup" })
    expect(client.verifyCalls).toHaveLength(0)
    await user.click(screen.getByRole("button", { name: "Apply setup" }))
    await screen.findByRole("button", { name: "Close setup" })
    expect(client.onboarding).toMatchObject({
      completed: true,
      completion_version: 1,
    })
    expect(client.verifyCalls).toHaveLength(1)
    await user.click(screen.getByRole("button", { name: "Close setup" }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})

function renderWizard(
  client: FixtureClient,
  onComplete: () => void,
  options: { onClose?: () => void; mode?: "first-run" | "review" } = {}
) {
  return render(
    <ThemeProvider storageKey="codemcp-desktop-setup-test-theme">
      <DesktopSetupWizard
        client={client}
        onComplete={onComplete}
        {...options}
      />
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
  completed?: boolean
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
    completed: Boolean(options.completed),
    completion_version: options.completed ? 1 : 0,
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
    setting("runtime", "transports.http.mcp.port", "MCP HTTP port"),
    setting("access", "permissions.mcp_config_read", "MCP config reads"),
    setting("shell", "shell.path", "Executable search paths"),
    setting(
      "integrations",
      "integrations.browser.enabled",
      "Browser integration"
    ),
    setting("tunnel", "transports.openai.enabled", "Secure tunnel"),
    {
      ...setting(
        "integrations",
        "integrations.codegraph.enabled",
        "CodeGraph enabled"
      ),
      Spec: {
        ...setting(
          "integrations",
          "integrations.codegraph.enabled",
          "CodeGraph enabled"
        ).Spec,
        Kind: "bool",
      },
      Value: "false",
    },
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
