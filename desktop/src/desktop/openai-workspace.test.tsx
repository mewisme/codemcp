import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopOpenAIWorkspace } from "./openai-workspace"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOpenAIState,
  setDesktopSurfaceBounds,
  setDesktopSurfaceVisible,
} from "./native"
import type {
  DesktopAgentSnapshot,
  DesktopAgentSurface,
  DesktopChatGPTStatus,
} from "./native"
import { projectOpenAIChildren } from "./openai-projection"

vi.mock("./native", () => ({
  readDesktopOpenAIState: vi.fn(),
  setDesktopSurfaceBounds: vi.fn().mockResolvedValue(undefined),
  setDesktopSurfaceVisible: vi.fn().mockResolvedValue(undefined),
  focusDesktopSurface: vi.fn().mockResolvedValue(undefined),
  invokeDesktopRuntimeOperation: vi.fn().mockResolvedValue(undefined),
}))

const first: DesktopAgentSnapshot = {
  id: "agent_0123456789abcdef",
  workspace_id: "ws_owner",
  backend: "chatgpt-web",
  depth: 1,
  state: "working",
  turn: 1,
  revision: 2,
}
const second: DesktopAgentSnapshot = {
  ...first,
  id: "agent_fedcba9876543210",
  state: "completed",
  revision: 5,
}
const firstSurface: DesktopAgentSurface = {
  surface_id: "surface_0123456789abcdef",
  owner: "managed_agent",
  agent_id: first.id,
  workspace_id: first.workspace_id,
  state: "acquired",
}

describe("Desktop native OpenAI child binding", () => {
  it("coalesces moving native rectangles and never shows the WebView at stale bounds", async () => {
    vi.mocked(setDesktopSurfaceBounds).mockClear()
    vi.mocked(setDesktopSurfaceVisible).mockClear()
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_bounds",
      run_id: "run_bounds",
      connection_generation: 1,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_bounds",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
      ],
    })
    let releaseFirst!: () => void
    vi.mocked(setDesktopSurfaceBounds).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
    )
    const view = render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_bounds"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const region = await screen.findByLabelText("Primary ChatGPT surface")
    await waitFor(() =>
      expect(region).toHaveAttribute("data-native-surface", "surface_bounds")
    )
    expect(region).toHaveClass("bg-transparent")
    expect(region).not.toHaveClass("bg-background", "border", "shadow-xs")

    let y = 100
    vi.spyOn(region, "getBoundingClientRect").mockImplementation(() => ({
      x: 50,
      y,
      left: 50,
      top: y,
      right: 550,
      bottom: y + 300,
      width: 500,
      height: 300,
      toJSON: () => ({}),
    }))
    window.dispatchEvent(new Event("scroll"))
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledWith("surface_bounds", {
        x: 50,
        y: 100,
        width: 500,
        height: 300,
      })
    )
    y = 130
    window.dispatchEvent(new Event("scroll"))
    y = 170
    window.dispatchEvent(new Event("scroll"))
    expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(1)
    expect(setDesktopSurfaceVisible).not.toHaveBeenCalledWith(
      "surface_bounds",
      true
    )

    releaseFirst()
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledWith("surface_bounds", {
        x: 50,
        y: 170,
        width: 500,
        height: 300,
      })
    )
    await waitFor(() =>
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_bounds",
        true
      )
    )
    expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(2)

    // Re-entering the same rectangle after clipping must still restore the
    // native child, not skip bounds because they match a stale cached rect.
    y = -400
    window.dispatchEvent(new Event("scroll"))
    await waitFor(() =>
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_bounds",
        false
      )
    )
    y = 170
    window.dispatchEvent(new Event("scroll"))
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(3)
    )
    await waitFor(() =>
      expect(
        vi
          .mocked(setDesktopSurfaceVisible)
          .mock.calls.filter(
            ([id, visible]) => id === "surface_bounds" && visible
          )
      ).toHaveLength(2)
    )
    view.unmount()
  })

  it("resizes two DOM previews without native geometry IPC until pointer release", async () => {
    vi.mocked(setDesktopSurfaceBounds).mockReset().mockResolvedValue(undefined)
    vi.mocked(setDesktopSurfaceVisible).mockReset().mockResolvedValue(undefined)
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValue(
      undefined as never
    )
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_drag",
      run_id: "run_drag",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          surface_id: "surface_primary_drag",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
        firstSurface,
      ],
    })
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_drag"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const child = await screen.findByLabelText(
      `Managed agent ${first.id} surface`
    )
    // Initial primary-only placeholder is replaced when fanout mounts.
    const primary = screen.getByLabelText("Primary ChatGPT surface")
    await waitFor(() =>
      expect(primary).toHaveAttribute(
        "data-native-surface",
        "surface_primary_drag"
      )
    )
    let leftWidth = 480
    let rightX = 490
    vi.spyOn(primary, "getBoundingClientRect").mockImplementation(() => ({
      x: 10,
      y: 80,
      left: 10,
      top: 80,
      right: leftWidth + 10,
      bottom: 580,
      width: leftWidth,
      height: 500,
      toJSON: () => ({}),
    }))
    vi.spyOn(child, "getBoundingClientRect").mockImplementation(() => ({
      x: rightX,
      y: 80,
      left: rightX,
      top: 80,
      right: 1010,
      bottom: 580,
      width: 1010 - rightX,
      height: 500,
      toJSON: () => ({}),
    }))
    fireEvent.scroll(window)
    fireEvent.resize(window)
    await waitFor(() => {
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_primary_drag",
        true
      )
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        firstSurface.surface_id,
        true
      )
    })
    vi.mocked(setDesktopSurfaceBounds).mockClear()
    vi.mocked(setDesktopSurfaceVisible).mockClear()

    const handle = document.querySelector('[data-slot="resizable-handle"]')
    expect(handle).not.toBeNull()
    fireEvent.pointerDown(handle!, { button: 0, pointerId: 1 })
    expect(
      document.querySelectorAll("[data-native-resize-preview]")
    ).toHaveLength(2)
    await waitFor(() => {
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_primary_drag",
        false
      )
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        firstSurface.surface_id,
        false
      )
    })
    vi.mocked(setDesktopSurfaceBounds).mockClear()
    leftWidth = 630
    rightX = 640
    for (let step = 0; step < 10; step++) {
      fireEvent.pointerMove(window, {
        buttons: 1,
        pointerId: 1,
        clientX: 500 + step * 14,
      })
      fireEvent.scroll(window)
    }
    expect(setDesktopSurfaceBounds).not.toHaveBeenCalled()

    let completeFirst!: () => void
    vi.mocked(setDesktopSurfaceBounds).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          completeFirst = resolve
        })
    )
    fireEvent.pointerUp(window, { button: 0, pointerId: 1 })
    await waitFor(() =>
      expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(2)
    )
    expect(
      document.querySelectorAll("[data-native-resize-preview]")
    ).toHaveLength(2)
    expect(setDesktopSurfaceBounds).toHaveBeenCalledWith(
      "surface_primary_drag",
      {
        x: 10,
        y: 80,
        width: 630,
        height: 500,
      }
    )
    expect(setDesktopSurfaceBounds).toHaveBeenCalledWith(
      firstSurface.surface_id,
      {
        x: 640,
        y: 80,
        width: 370,
        height: 500,
      }
    )
    completeFirst()
    await waitFor(() =>
      expect(
        document.querySelectorAll("[data-native-resize-preview]")
      ).toHaveLength(0)
    )
    expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
      "surface_primary_drag",
      true
    )
    expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
      firstSurface.surface_id,
      true
    )
    expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(2)

    // Pointer cancellation must restore both native children as well.
    fireEvent.pointerDown(handle!, { button: 0, pointerId: 2 })
    expect(
      document.querySelectorAll("[data-native-resize-preview]")
    ).toHaveLength(2)
    fireEvent.pointerCancel(window, { button: 0, pointerId: 2 })
    await waitFor(() =>
      expect(
        document.querySelectorAll("[data-native-resize-preview]")
      ).toHaveLength(0)
    )
    expect(setDesktopSurfaceBounds).toHaveBeenCalledTimes(4)
  })
  it("only presents actual managed executions with canonical acquired surfaces", () => {
    expect(projectOpenAIChildren([first, second], [], {}, [])).toEqual([])
    const primary: DesktopAgentSurface = {
      ...firstSurface,
      surface_id: "surface_primary",
      owner: "launcher_primary",
    }
    expect(projectOpenAIChildren([first, second], [primary], {}, [])).toEqual(
      []
    )
    expect(
      projectOpenAIChildren([first, second], [firstSurface], {}, [])
    ).toEqual([
      { agent: first, surfaceId: firstSurface.surface_id, live: true },
    ])
  })

  it("retains terminal agent tabs after native surface release until Manager retention ends", () => {
    const known = { [second.id]: "surface_previous" }
    expect(projectOpenAIChildren([second], [], known, [])).toEqual([
      { agent: second, surfaceId: "surface_previous", live: false },
    ])
    expect(projectOpenAIChildren([], [], known, [])).toEqual([])
    expect(
      projectOpenAIChildren(
        [second],
        [
          {
            ...firstSurface,
            agent_id: second.id,
            surface_id: "surface_previous",
            state: "released",
          },
        ],
        {},
        []
      )
    ).toEqual([{ agent: second, surfaceId: "surface_previous", live: false }])
  })

  it("hiding tabs is presentation-only and never creates or cancels a managed agent", () => {
    expect(
      projectOpenAIChildren([first], [firstSurface], {}, [first.id])
    ).toEqual([])
  })

  it("renders a real child in the resizable fanout and routes Cancel to Go", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_a",
      run_id: "run_a",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          surface_id: "surface_primary",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
        firstSurface,
      ],
    })
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_a"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await screen.findByText("1 managed agents")
    expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
      "data-native-surface",
      "surface_primary"
    )
    expect(
      screen.getByLabelText("Managed agent " + first.id + " surface")
    ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
    await user.click(
      screen.getByRole("button", { name: "Cancel selected agent" })
    )
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "managed-agent.cancel",
        { agent_id: first.id },
        false,
        "target_a",
        1,
        "run_a"
      )
    )
  })

  it("switches two real child WebSurfaces without creating or cancelling executions", async () => {
    const other: DesktopAgentSurface = {
      ...firstSurface,
      surface_id: "surface_fedcba9876543210",
      agent_id: second.id,
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_b",
      run_id: "run_b",
      connection_generation: 2,
      synchronized: true,
      agents: [first, second],
      surfaces: [firstSurface, other],
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockClear()
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_b"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await screen.findByText("2 managed agents")
    await user.click(screen.getByRole("tab", { name: /543210/ }))
    expect(screen.getByRole("tab", { name: /543210/ })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(
      await screen.findByLabelText("Managed agent " + second.id + " surface")
    ).toHaveAttribute("data-native-surface", other.surface_id)
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(([operation]) => operation === "managed-agent.cancel")
    ).toBe(false)
  })

  it("automatically opens the Desktop primary WebView and waits for verified status", async () => {
    const status: DesktopChatGPTStatus = {
      enabled: true,
      state: "needs_login",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: false,
      desktop_primary_attached: false,
      authenticated: false,
    }
    const state = {
      target_id: "target_login",
      run_id: "run_login",
      connection_generation: 1,
      synchronized: true,
      agents: [],
      surfaces: [] as DesktopAgentSurface[],
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue(state)
    let finishLogin!: (value: DesktopChatGPTStatus) => void
    const loginPending = new Promise<DesktopChatGPTStatus>((resolve) => {
      finishLogin = resolve
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.login")
          return (await loginPending) as never
        return status as never
      }
    )
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_login"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "integration.chatgpt-web.login",
        undefined,
        false,
        "target_login",
        1,
        "run_login"
      )
    )
    expect(
      screen.getByText(/Complete sign-in in the primary Desktop WebView/)
    ).toBeInTheDocument()
    state.surfaces = [
      {
        surface_id: "surface_login",
        owner: "launcher_primary",
        agent_id: "",
        workspace_id: "",
        state: "acquired",
      },
    ]
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    await waitFor(() =>
      expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
        "data-native-surface",
        "surface_login"
      )
    )
    finishLogin({
      ...status,
      state: "ready",
      desktop_profile_ready: true,
      authenticated: true,
    })
    expect(await screen.findByText("ChatGPT connected")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", {
        name: /Sign in again|Sign in to ChatGPT|Reopen ChatGPT/i,
      })
    ).not.toBeInTheDocument()
    expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
      "data-native-surface",
      "surface_login"
    )
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.filter(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toHaveLength(1)
  })

  it("restores a persisted authenticated profile without a second click after Desktop reload", async () => {
    const status: DesktopChatGPTStatus = {
      enabled: true,
      state: "ready",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: true,
      desktop_primary_attached: false,
      authenticated: true,
    }
    const state = {
      target_id: "target_resume",
      run_id: "run_resume",
      connection_generation: 9,
      synchronized: true,
      agents: [],
      surfaces: [] as DesktopAgentSurface[],
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue(state)
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.status")
          return status as never
        if (operation === "integration.chatgpt-web.login") {
          state.surfaces = [
            {
              surface_id: "surface_resume",
              owner: "launcher_primary",
              agent_id: "",
              workspace_id: "",
              state: "acquired",
            },
          ]
          return { ...status, desktop_primary_attached: true } as never
        }
        throw new Error(`unexpected operation ${operation}`)
      }
    )
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_resume"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await waitFor(() =>
      expect(
        vi
          .mocked(invokeDesktopRuntimeOperation)
          .mock.calls.filter(
            ([operation]) => operation === "integration.chatgpt-web.login"
          )
      ).toHaveLength(1)
    )
    expect(await screen.findByText("ChatGPT connected")).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
        "data-native-surface",
        "surface_resume"
      )
    )
    expect(
      screen.queryByRole("button", {
        name: /Sign in to ChatGPT|Reopen ChatGPT/i,
      })
    ).not.toBeInTheDocument()
  })

  it("does not ask for a second sign-in while a verified primary WebView synchronizes", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_ready",
      run_id: "run_ready",
      connection_generation: 5,
      synchronized: true,
      agents: [],
      surfaces: [],
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValue({
      enabled: true,
      state: "ready",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: true,
      desktop_primary_attached: true,
      authenticated: true,
    })
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_ready"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(await screen.findByText("ChatGPT connected")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: /Sign in|Reopen ChatGPT/i })
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(/Connecting the authenticated Desktop WebView/)
    ).toBeInTheDocument()
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toBe(false)
  })

  it("continues verifying an already attached login surface after a UI reload without issuing duplicate login operations", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_verifying",
      run_id: "run_verifying",
      connection_generation: 6,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_existing",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
      ],
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValue({
      enabled: true,
      state: "needs_login",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: false,
      desktop_primary_attached: true,
      desktop_login_in_progress: true,
      authenticated: false,
    })
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_verifying"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(
      await screen.findByText("Verifying ChatGPT session")
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", {
        name: /Sign in to ChatGPT|Checking ChatGPT sign-in/i,
      })
    ).not.toBeInTheDocument()
    expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
      "data-native-surface",
      "surface_existing"
    )
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toBe(false)
  })

  it("automatically rechecks an orphaned login surface after reload", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_orphaned",
      run_id: "run_orphaned",
      connection_generation: 8,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_orphaned",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
      ],
    })
    const status: DesktopChatGPTStatus = {
      enabled: true,
      state: "needs_login",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: false,
      desktop_primary_attached: true,
      desktop_login_in_progress: false,
      authenticated: false,
    }
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.login")
          return {
            ...status,
            state: "ready",
            desktop_profile_ready: true,
            authenticated: true,
          } as never
        return status as never
      }
    )
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_orphaned"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await waitFor(() =>
      expect(
        vi
          .mocked(invokeDesktopRuntimeOperation)
          .mock.calls.filter(
            ([operation]) => operation === "integration.chatgpt-web.login"
          )
      ).toHaveLength(1)
    )
    expect(await screen.findByText("ChatGPT connected")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", {
        name: /Sign in to ChatGPT|Checking ChatGPT sign-in/i,
      })
    ).not.toBeInTheDocument()
  })
})
