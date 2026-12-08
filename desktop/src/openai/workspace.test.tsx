import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { toast } from "sonner"
import { describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  },
}))
import type {
  DesktopAgentSnapshot,
  DesktopAgentSurface,
  DesktopChatGPTStatus,
} from "@/native"
import {
  cancelDesktopChatGPTLogin,
  focusDesktopSurface,
  insertDesktopSurfacePromptText,
  invokeDesktopRuntimeOperation,
  readDesktopOpenAIState,
  reconcileDesktopSurfaceBounds,
  resyncDesktopOpenAIState,
  setDesktopSurfaceAppearance,
  setDesktopSurfaceBounds,
  setDesktopSurfaceCanvasEffect,
  setDesktopSurfaceCanvasWallpaper,
  setDesktopSurfaceVisible,
} from "@/native"

import { projectOpenAIChildren } from "./openai-projection"
import { DesktopOpenAIWorkspace } from "./workspace"

const mockPresentation = vi.hoisted(() => ({
  mode: "standard" as "standard" | "canvas",
  surfaceTransparency: 24,
  syncCanvasToWebView: false,
  currentEffect: "grid" as "grid" | "vhs" | "shatter" | null,
  active: true,
}))
const mockTheme = vi.hoisted(() => ({
  current: "light" as "light" | "dark" | "system",
}))
const mockCanvasWallpaper = vi.hoisted(() => ({
  current: null as null | {
    image: string
    left: number
    top: number
    width: number
    height: number
  },
}))

vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: mockTheme.current }),
}))

vi.mock("@/presentation/state", () => ({
  useDesktopPresentation: () => ({
    preferences: mockPresentation,
    effectiveEffect: mockPresentation.currentEffect,
    active: mockPresentation.active,
  }),
}))
vi.mock("@/presentation/native-wallpaper", () => ({
  useDesktopCanvasWallpaper: () => mockCanvasWallpaper.current,
}))

vi.mock("@/native", () => ({
  readDesktopOpenAIState: vi.fn(),
  resyncDesktopOpenAIState: vi.fn().mockResolvedValue(undefined),
  setDesktopSurfaceAppearance: vi.fn().mockResolvedValue(undefined),
  setDesktopSurfaceCanvasWallpaper: vi.fn().mockResolvedValue(undefined),
  setDesktopSurfaceCanvasEffect: vi.fn().mockResolvedValue(undefined),
  insertDesktopSurfacePromptText: vi.fn().mockResolvedValue(true),
  setDesktopSurfaceBounds: vi.fn().mockResolvedValue(undefined),
  reconcileDesktopSurfaceBounds: vi.fn().mockResolvedValue(false),
  setDesktopSurfaceVisible: vi.fn().mockResolvedValue(undefined),
  focusDesktopSurface: vi.fn().mockResolvedValue(undefined),
  invokeDesktopRuntimeOperation: vi.fn().mockResolvedValue(undefined),
  cancelDesktopChatGPTLogin: vi.fn().mockResolvedValue(true),
}))

async function expectAgentCount(count: number) {
  expect(await screen.findByText(`${count} sessions`)).toBeInTheDocument()
}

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
  it("reports stalled native synchronization and offers an actual snapshot Retry", async () => {
    vi.useFakeTimers()
    const stale = {
      target_id: "target_stalled",
      run_id: "run_stalled",
      connection_generation: 7,
      synchronized: false,
      agents: [],
      surfaces: [],
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue(stale)
    vi.mocked(resyncDesktopOpenAIState).mockClear()
    const view = render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_stalled"
          panels={{ primary: 65, fanout: 35 }}
          collapsed
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    try {
      await act(async () => vi.advanceTimersByTimeAsync(1_200))
      expect(toast.info).toHaveBeenCalledWith(
        "Synchronizing native managed-agent state with the active runtime.",
        expect.objectContaining({ id: "desktop-openai-state" })
      )
      await act(async () => vi.advanceTimersByTimeAsync(12_100))
      const failed = vi
        .mocked(toast.error)
        .mock.calls.find(
          ([message]) =>
            message === "Native managed-agent synchronization timed out."
        )
      expect(failed).toBeDefined()
      expect(failed?.[1]).toEqual(
        expect.objectContaining({
          id: "desktop-openai-state",
          action: expect.objectContaining({ label: "Retry" }),
        })
      )
      const onRetry = (
        failed?.[1]?.action as { onClick: () => void } | undefined
      )?.onClick
      await act(async () => onRetry?.())
      expect(resyncDesktopOpenAIState).toHaveBeenCalledWith(stale)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("defers native-overlapping workspace menus until the host confirms parking", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_menu_gate",
      run_id: "run_menu_gate",
      connection_generation: 1,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_menu_gate",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
      ],
    })
    function ControlledMenu() {
      const [ready, setReady] = useState(false)
      const [requested, setRequested] = useState(false)
      return (
        <TooltipProvider>
          <button type="button" onClick={() => setReady(true)}>
            Confirm parking
          </button>
          <span data-testid="menu-requested">{String(requested)}</span>
          <DesktopOpenAIWorkspace
            phase="connected"
            targetId="target_menu_gate"
            panels={{ primary: 65, fanout: 35 }}
            collapsed={false}
            obscured={requested}
            menuPresentationReady={ready}
            onMenuOpenChange={setRequested}
            onPanelsChange={vi.fn()}
            onCollapsedChange={vi.fn()}
          />
        </TooltipProvider>
      )
    }
    const user = userEvent.setup()
    render(<ControlledMenu />)
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "OpenAI workspace details and actions",
      }),
      { key: "Enter" }
    )
    expect(await screen.findByTestId("menu-requested")).toHaveTextContent(
      "true"
    )
    expect(screen.queryByText("Workspace status")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Confirm parking" }))
    expect(await screen.findByText("Workspace status")).toBeInTheDocument()
  })

  it("inserts a selected workspace or global Prompt into the primary draft without submitting", async () => {
    vi.mocked(insertDesktopSurfacePromptText).mockClear()
    vi.mocked(focusDesktopSurface).mockClear()
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation, input) => {
        if (operation === "workspace.list") {
          return [
            { id: "ws_example", path: "/project/a-long-workspace-directory" },
          ]
        }
        if (operation === "skill.inventory.list") {
          return { effective: true, skills: [{ name: "review" }] }
        }
        if (operation === "prompt.get") {
          const name = (input as { name: string }).name
          return {
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text:
                    name === "commit"
                      ? "Commit changes"
                      : "Global instructions",
                },
              },
            ],
          }
        }
        if (operation === "prompt.list") {
          return [
            {
              scope: "workspace",
              definition: {
                version: 1,
                name: "commit",
                description: "Save changes",
                messages: [],
              },
            },
            {
              scope: "global",
              definition: {
                version: 1,
                name: "commit",
                description: "Overridden global action",
                messages: [],
              },
            },
            {
              scope: "global",
              definition: { version: 1, name: "global_only", messages: [] },
            },
            {
              scope: "global",
              definition: { version: 1, name: "review", messages: [] },
            },
          ]
        }
        return undefined
      }
    )
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "prompt_target",
      run_id: "prompt_run",
      connection_generation: 4,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_prompt_primary",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
      ],
    })
    const user = userEvent.setup()
    const view = render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="prompt_target"
          panels={{ primary: 100, fanout: 0 }}
          collapsed
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    try {
      const primaryRegion = await screen.findByLabelText(
        "Primary ChatGPT surface"
      )
      vi.spyOn(primaryRegion, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: 40,
            y: 100,
            left: 40,
            top: 100,
            right: 840,
            bottom: 700,
            width: 800,
            height: 600,
          }) as DOMRect
      )
      window.dispatchEvent(new Event("resize"))
      await waitFor(() =>
        expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
          "surface_prompt_primary",
          true
        )
      )
      await user.click(
        await screen.findByRole("button", { name: "Browse Prompts" })
      )
      expect(
        await screen.findByRole("dialog", { name: "Insert Prompt" })
      ).toBeInTheDocument()
      expect(
        await screen.findByRole("button", { name: "Insert Prompt commit" })
      ).toBeEnabled()
      expect(
        screen.getAllByRole("button", { name: "Insert Prompt commit" })
      ).toHaveLength(1)
      expect(screen.getByText("Save changes")).toBeInTheDocument()
      expect(
        document.querySelectorAll(
          "[data-prompt-scope-dialog] [data-slot='scroll-area']"
        )
      ).toHaveLength(2)
      let releaseReveal: () => void = () => {}
      const revealGate = new Promise<void>((resolve) => {
        releaseReveal = resolve
      })
      let blockReveal = true
      vi.mocked(setDesktopSurfaceVisible).mockImplementation(
        async (_surfaceId, visible) => {
          if (visible && blockReveal) await revealGate
        }
      )
      await user.click(
        screen.getByRole("button", { name: "Insert Prompt commit" })
      )
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Insert Prompt" })
        ).not.toBeInTheDocument()
      )
      expect(insertDesktopSurfacePromptText).not.toHaveBeenCalled()
      expect(focusDesktopSurface).not.toHaveBeenCalled()
      blockReveal = false
      releaseReveal()
      await waitFor(() =>
        expect(insertDesktopSurfacePromptText).toHaveBeenCalledWith(
          "surface_prompt_primary",
          "Commit changes"
        )
      )
      expect(focusDesktopSurface).toHaveBeenCalledWith("surface_prompt_primary")
      expect(
        vi.mocked(focusDesktopSurface).mock.invocationCallOrder[0]
      ).toBeLessThan(
        vi.mocked(insertDesktopSurfacePromptText).mock.invocationCallOrder[0]
      )
      expect(
        screen.queryByRole("dialog", { name: "Insert Prompt" })
      ).not.toBeInTheDocument()
      expect(
        vi
          .mocked(invokeDesktopRuntimeOperation)
          .mock.calls.some(([operation]) => operation === "managed-agent.spawn")
      ).toBe(false)

      await user.click(screen.getByRole("button", { name: "Browse Prompts" }))
      await user.click(screen.getByRole("button", { name: "Global Prompts" }))
      await user.click(
        await screen.findByRole("button", { name: "Insert Prompt global_only" })
      )
      await waitFor(() =>
        expect(insertDesktopSurfacePromptText).toHaveBeenCalledWith(
          "surface_prompt_primary",
          "Global instructions"
        )
      )
      expect(vi.mocked(insertDesktopSurfacePromptText).mock.calls).toHaveLength(
        2
      )
    } finally {
      view.unmount()
      vi.mocked(setDesktopSurfaceVisible).mockResolvedValue(undefined)
    }
  })
  it("syncs an opted-in Canvas effect to primary and managed surfaces, then cleans up", async () => {
    mockPresentation.mode = "canvas"
    mockPresentation.syncCanvasToWebView = true
    mockPresentation.currentEffect = "grid"
    mockPresentation.active = true
    vi.mocked(setDesktopSurfaceCanvasEffect).mockClear()
    const surfaceId = "surface_effect_primary"
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_effect",
      run_id: "run_effect",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          surface_id: surfaceId,
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
        firstSurface,
      ],
    })
    const element = () => (
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_effect"
          panels={{ primary: 65, fanout: 35 }}
          collapsed
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const view = render(element())
    try {
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
          surfaceId,
          "grid",
          true
        )
      )
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
          firstSurface.surface_id,
          "grid",
          true
        )
      )

      mockPresentation.currentEffect = "shatter"
      act(() => view.rerender(element()))
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
          surfaceId,
          "none",
          true
        )
      )

      mockPresentation.currentEffect = "vhs"
      mockPresentation.active = false
      act(() => view.rerender(element()))
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
          surfaceId,
          "vhs",
          false
        )
      )

      mockPresentation.syncCanvasToWebView = false
      act(() => view.rerender(element()))
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
          surfaceId,
          "none",
          false
        )
      )
    } finally {
      view.unmount()
      mockPresentation.mode = "standard"
      mockPresentation.syncCanvasToWebView = false
      mockPresentation.currentEffect = "grid"
      mockPresentation.active = true
    }
  })

  it("serializes fast appearance changes so the latest agent theme wins", async () => {
    mockTheme.current = "dark"
    let finishFirst!: () => void
    vi.mocked(setDesktopSurfaceAppearance)
      .mockReset()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve
          })
      )
      .mockResolvedValue(undefined)
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_theme_race",
      run_id: "run_theme_race",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [firstSurface],
    })
    const element = () => (
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_theme_race"
          panels={{ primary: 65, fanout: 35 }}
          collapsed
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const view = render(element())
    try {
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          firstSurface.surface_id,
          "dark",
          false,
          24
        )
      )
      mockTheme.current = "light"
      act(() => view.rerender(element()))
      expect(setDesktopSurfaceAppearance).toHaveBeenCalledTimes(1)
      await act(async () => finishFirst())
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenLastCalledWith(
          firstSurface.surface_id,
          "light",
          false,
          24
        )
      )
    } finally {
      view.unmount()
      mockTheme.current = "light"
      vi.mocked(setDesktopSurfaceAppearance)
        .mockReset()
        .mockResolvedValue(undefined)
    }
  })

  it("tracks OS prefers-color-scheme changes for managed surfaces", async () => {
    const originalMatchMedia = window.matchMedia
    let systemDark = false
    const subscribers = new Set<EventListener>()
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        media: query,
        get matches() {
          return systemDark && query === "(prefers-color-scheme: dark)"
        },
        addEventListener: (_type: string, listener: EventListener) =>
          subscribers.add(listener),
        removeEventListener: (_type: string, listener: EventListener) =>
          subscribers.delete(listener),
      }),
    })
    mockTheme.current = "system"
    vi.mocked(setDesktopSurfaceAppearance).mockClear()
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_system_theme",
      run_id: "run_system_theme",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [firstSurface],
    })
    const view = render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_system_theme"
          panels={{ primary: 65, fanout: 35 }}
          collapsed
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    try {
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          firstSurface.surface_id,
          "light",
          false,
          24
        )
      )
      act(() => {
        systemDark = true
        subscribers.forEach((listener) => listener(new Event("change")))
      })
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          firstSurface.surface_id,
          "dark",
          false,
          24
        )
      )
    } finally {
      view.unmount()
      mockTheme.current = "light"
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

  it("mirrors full surface configuration to all acquired agents, including hidden tabs", async () => {
    mockTheme.current = "dark"
    mockPresentation.mode = "canvas"
    mockPresentation.syncCanvasToWebView = false
    mockPresentation.surfaceTransparency = 48
    vi.mocked(setDesktopSurfaceAppearance).mockClear()
    vi.mocked(setDesktopSurfaceCanvasEffect).mockClear()
    const primaryId = "surface_theme_primary"
    const secondSurface = {
      ...firstSurface,
      surface_id: "surface_theme_second",
      agent_id: second.id,
    }
    const firstState = {
      target_id: "target_agent_theme",
      run_id: "run_agent_theme",
      connection_generation: 1,
      synchronized: true,
      agents: [first, { ...second, state: "working" }],
      surfaces: [
        {
          surface_id: primaryId,
          owner: "launcher_primary" as const,
          agent_id: "",
          workspace_id: "",
          state: "acquired" as const,
        },
        firstSurface,
        secondSurface,
        {
          ...firstSurface,
          surface_id: "surface_released",
          state: "released" as const,
        },
      ],
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue(firstState)
    const element = () => (
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_agent_theme"
          panels={{ primary: 65, fanout: 35 }}
          collapsed
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const view = render(element())
    try {
      await waitFor(() => {
        for (const id of [
          primaryId,
          firstSurface.surface_id,
          secondSurface.surface_id,
        ]) {
          expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
            id,
            "dark",
            false,
            48
          )
        }
      })
      expect(
        vi
          .mocked(setDesktopSurfaceAppearance)
          .mock.calls.some(([id]) => id === "surface_released")
      ).toBe(false)

      mockPresentation.syncCanvasToWebView = true
      act(() => view.rerender(element()))
      await waitFor(() => {
        for (const id of [
          primaryId,
          firstSurface.surface_id,
          secondSurface.surface_id,
        ]) {
          expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
            id,
            "dark",
            true,
            48
          )
          expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
            id,
            "grid",
            true
          )
        }
      })

      mockPresentation.surfaceTransparency = 74
      act(() => view.rerender(element()))
      await waitFor(() => {
        for (const id of [firstSurface.surface_id, secondSurface.surface_id]) {
          expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
            id,
            "dark",
            true,
            74
          )
        }
      })

      const newSurface = {
        ...firstSurface,
        surface_id: "surface_theme_new",
        agent_id: "agent_3333333333333333",
      }
      vi.mocked(readDesktopOpenAIState).mockResolvedValue({
        ...firstState,
        surfaces: [...firstState.surfaces, newSurface],
      })
      fireEvent.click(
        screen.getByRole("button", { name: "Refresh OpenAI workspace" })
      )
      await waitFor(() => {
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          newSurface.surface_id,
          "dark",
          true,
          74
        )
        expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
          newSurface.surface_id,
          "grid",
          true
        )
      })

      mockPresentation.syncCanvasToWebView = false
      mockTheme.current = "light"
      act(() => view.rerender(element()))
      await waitFor(() => {
        for (const id of [
          primaryId,
          firstSurface.surface_id,
          secondSurface.surface_id,
          newSurface.surface_id,
        ]) {
          expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
            id,
            "light",
            false,
            74
          )
          expect(setDesktopSurfaceCanvasEffect).toHaveBeenCalledWith(
            id,
            "none",
            true
          )
        }
      })
    } finally {
      view.unmount()
      mockTheme.current = "light"
      mockPresentation.mode = "standard"
      mockPresentation.syncCanvasToWebView = false
      mockPresentation.surfaceTransparency = 24
    }
  })

  it("sends Canvas wallpaper in Desktop coordinates to primary and agent surfaces", async () => {
    mockPresentation.mode = "canvas"
    mockPresentation.syncCanvasToWebView = false
    mockCanvasWallpaper.current = {
      image: "data:image/webp;base64,AAAA",
      left: 20,
      top: 10,
      width: 1440,
      height: 900,
    }
    vi.mocked(setDesktopSurfaceCanvasWallpaper).mockClear()
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_wallpaper",
      run_id: "run_wallpaper",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          surface_id: "surface_wallpaper",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
        firstSurface,
      ],
    })
    const element = () => (
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_wallpaper"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const view = render(element())
    try {
      const region = await screen.findByLabelText("Primary ChatGPT surface")
      let left = 300
      vi.spyOn(region, "getBoundingClientRect").mockImplementation(() => ({
        x: left,
        y: 110,
        left,
        top: 110,
        right: left + 500,
        bottom: 510,
        width: 500,
        height: 400,
        toJSON: () => ({}),
      }))
      const agentRegion = await screen.findByLabelText(
        `Managed agent ${first.id} surface`
      )
      vi.spyOn(agentRegion, "getBoundingClientRect").mockImplementation(() => ({
        x: 820,
        y: 110,
        left: 820,
        top: 110,
        right: 1120,
        bottom: 510,
        width: 300,
        height: 400,
        toJSON: () => ({}),
      }))
      window.dispatchEvent(new Event("scroll"))
      // Even if a previously rasterized wallpaper is available, leaving the
      // option off must not send pixels into the ChatGPT WebView.
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          "surface_wallpaper",
          "light",
          false,
          24
        )
      )
      expect(setDesktopSurfaceCanvasWallpaper).not.toHaveBeenCalled()
      mockPresentation.syncCanvasToWebView = true
      act(() => view.rerender(element()))
      window.dispatchEvent(new Event("scroll"))
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasWallpaper).toHaveBeenCalledWith(
          "surface_wallpaper",
          "data:image/webp;base64,AAAA",
          1440,
          900,
          -280,
          -100
        )
      )
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasWallpaper).toHaveBeenCalledWith(
          firstSurface.surface_id,
          "data:image/webp;base64,AAAA",
          1440,
          900,
          -800,
          -100
        )
      )
      left = 360
      window.dispatchEvent(new Event("scroll"))
      await waitFor(() =>
        expect(setDesktopSurfaceCanvasWallpaper).toHaveBeenCalledWith(
          "surface_wallpaper",
          "",
          1440,
          900,
          -340,
          -100
        )
      )

      // Disabling Canvas sync must stop wallpaper transfers while keeping
      // Desktop itself in Canvas mode.
      mockPresentation.syncCanvasToWebView = false
      act(() => view.rerender(element()))
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          "surface_wallpaper",
          "light",
          false,
          24
        )
      )
      const sent = vi.mocked(setDesktopSurfaceCanvasWallpaper).mock.calls.length
      left = 420
      window.dispatchEvent(new Event("scroll"))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500))
      expect(setDesktopSurfaceCanvasWallpaper).toHaveBeenCalledTimes(sent)
    } finally {
      view.unmount()
      mockCanvasWallpaper.current = null
      mockPresentation.syncCanvasToWebView = false
      mockPresentation.mode = "standard"
    }
  })

  it("coalesces primary opacity changes and synchronizes the agent surface", async () => {
    mockPresentation.mode = "canvas"
    mockPresentation.syncCanvasToWebView = true
    mockPresentation.surfaceTransparency = 35
    vi.mocked(setDesktopSurfaceAppearance).mockClear()
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_canvas",
      run_id: "run_canvas",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          surface_id: "surface_canvas_primary",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
        { ...firstSurface, surface_id: "surface_canvas_agent" },
      ],
    })
    const element = () => (
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_canvas"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const view = render(element())
    try {
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          "surface_canvas_primary",
          "light",
          true,
          35
        )
      )
      act(() => {
        mockPresentation.surfaceTransparency = 55
        view.rerender(element())
      })
      act(() => {
        mockPresentation.surfaceTransparency = 80
        view.rerender(element())
      })
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          "surface_canvas_primary",
          "light",
          true,
          80
        )
      )
      expect(setDesktopSurfaceAppearance).not.toHaveBeenCalledWith(
        "surface_canvas_primary",
        "light",
        true,
        55
      )
      expect(
        vi
          .mocked(setDesktopSurfaceAppearance)
          .mock.calls.some(
            ([surfaceId]) => surfaceId === "surface_canvas_agent"
          )
      ).toBe(true)
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          "surface_canvas_agent",
          "light",
          true,
          80
        )
      )
      act(() => {
        mockPresentation.mode = "standard"
        view.rerender(element())
      })
      await waitFor(() =>
        expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
          "surface_canvas_primary",
          "light",
          false,
          80
        )
      )
    } finally {
      view.unmount()
      mockPresentation.mode = "standard"
      mockPresentation.syncCanvasToWebView = false
      mockPresentation.surfaceTransparency = 24
    }
  })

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
    await waitFor(() =>
      expect(setDesktopSurfaceAppearance).toHaveBeenCalledWith(
        "surface_bounds",
        "light",
        false,
        24
      )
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
  it("exposes a manual Show primary WebView action even while ChatGPT is authenticated", async () => {
    vi.mocked(setDesktopSurfaceBounds).mockReset().mockResolvedValue(undefined)
    vi.mocked(setDesktopSurfaceVisible).mockReset().mockResolvedValue(undefined)
    const intervalSpy = vi.spyOn(window, "setInterval")
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_reveal",
      run_id: "run_reveal",
      connection_generation: 1,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_reveal",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
      ],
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
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_reveal"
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
      expect(region).toHaveAttribute("data-native-surface", "surface_reveal")
    )
    vi.spyOn(region, "getBoundingClientRect").mockImplementation(() => ({
      x: 25,
      y: 100,
      left: 25,
      top: 100,
      right: 525,
      bottom: 500,
      width: 500,
      height: 400,
      toJSON: () => ({}),
    }))
    fireEvent.scroll(window)
    await waitFor(() =>
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_reveal",
        true
      )
    )
    vi.mocked(setDesktopSurfaceVisible).mockClear()
    vi.mocked(setDesktopSurfaceBounds).mockClear()
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "OpenAI workspace details and actions",
      }),
      { key: "Enter" }
    )
    await user.click(
      await screen.findByRole("menuitem", { name: "Reveal primary WebView" })
    )
    await waitFor(() => {
      expect(setDesktopSurfaceBounds).toHaveBeenCalledWith("surface_reveal", {
        x: 25,
        y: 100,
        width: 500,
        height: 400,
      })
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_reveal",
        true
      )
    })
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toBe(false)

    // A native WebView2 child renders over DOM portals. Opening the menu must
    // suspend it before displaying status, then restore it without logging in.
    vi.mocked(setDesktopSurfaceVisible).mockClear()
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "OpenAI workspace details and actions",
      }),
      { key: "Enter" }
    )
    expect(await screen.findByText("Workspace status")).toBeInTheDocument()
    await waitFor(() =>
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_reveal",
        false
      )
    )
    await user.keyboard("{Escape}")
    await waitFor(() =>
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_reveal",
        true
      )
    )

    // Native geometry must be checked even when the DOM rectangle has not
    // moved; a stale WebView2 controller is reconciled without navigation.
    // The same watchdog periodically reasserts native visibility.
    const watchdogs = intervalSpy.mock.calls.filter(
      ([, delay]) => delay === 2500
    )
    expect(watchdogs.length).toBeGreaterThan(0)
    vi.mocked(setDesktopSurfaceVisible).mockClear()
    vi.mocked(setDesktopSurfaceBounds).mockClear()
    vi.mocked(reconcileDesktopSurfaceBounds).mockClear()
    const watchdog = watchdogs.at(-1)?.[0]
    expect(typeof watchdog).toBe("function")
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7000)
    await act(async () => (watchdog as () => void)())
    await waitFor(() =>
      expect(reconcileDesktopSurfaceBounds).toHaveBeenCalledWith(
        "surface_reveal",
        { x: 25, y: 100, width: 500, height: 400 }
      )
    )
    await waitFor(() =>
      expect(setDesktopSurfaceVisible).toHaveBeenCalledWith(
        "surface_reveal",
        true
      )
    )
    expect(setDesktopSurfaceBounds).not.toHaveBeenCalled()
    dateSpy.mockRestore()
    intervalSpy.mockRestore()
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

  it("keeps the divider mounted and restores the native agent surface when collapse is toggled", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_collapsible",
      run_id: "run_collapsible",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          ...firstSurface,
          surface_id: "surface_collapsible_primary",
          owner: "launcher_primary",
          agent_id: "",
        },
        firstSurface,
      ],
    })
    let toggleCollapsed!: (collapsed: boolean) => void
    function ControlledWorkspace() {
      const [collapsed, setCollapsed] = useState(false)
      toggleCollapsed = setCollapsed
      const [panels, setPanels] = useState<Record<string, number>>({
        primary: 65,
        fanout: 35,
      })
      return (
        <TooltipProvider>
          <DesktopOpenAIWorkspace
            phase="connected"
            targetId="target_collapsible"
            panels={panels}
            collapsed={collapsed}
            obscured={false}
            onPanelsChange={setPanels}
            onCollapsedChange={setCollapsed}
          />
        </TooltipProvider>
      )
    }
    render(<ControlledWorkspace />)
    expect(
      await screen.findByLabelText(`Managed agent ${first.id} surface`)
    ).toBeInTheDocument()
    const group = document.querySelector('[data-slot="resizable-panel-group"]')
    const divider = document.querySelector('[data-slot="resizable-handle"]')
    expect(group).not.toBeNull()
    expect(divider).not.toBeNull()
    expect(divider).toHaveAttribute("role", "separator")

    act(() => toggleCollapsed(true))
    await waitFor(() => {
      expect(
        screen.queryByLabelText(`Managed agent ${first.id} surface`)
      ).toBeNull()
      expect(
        document.querySelector('[data-slot="resizable-panel-group"]')
      ).toBe(group)
      expect(document.querySelector('[data-slot="resizable-handle"]')).toBe(
        divider
      )
    })

    act(() => toggleCollapsed(false))
    expect(
      await screen.findByLabelText(`Managed agent ${first.id} surface`)
    ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
    expect(document.querySelector('[data-slot="resizable-handle"]')).toBe(
      divider
    )
  })

  it("keeps an empty fanout resizable across collapse and agent lifecycle changes", async () => {
    let withChild = false
    const primary = {
      surface_id: "surface_primary_empty_fanout",
      owner: "launcher_primary" as const,
      agent_id: "",
      workspace_id: "",
      state: "acquired" as const,
    }
    vi.mocked(readDesktopOpenAIState).mockImplementation(async () => ({
      target_id: "target_empty_fanout",
      run_id: "run_empty_fanout",
      connection_generation: 1,
      synchronized: true,
      agents: withChild ? [first] : [],
      surfaces: withChild ? [primary, firstSurface] : [primary],
    }))
    function ControlledWorkspace() {
      const [collapsed, setCollapsed] = useState(true)
      const [panels, setPanels] = useState<Record<string, number>>({
        primary: 65,
        fanout: 35,
      })
      return (
        <TooltipProvider>
          <DesktopOpenAIWorkspace
            phase="connected"
            targetId="target_empty_fanout"
            panels={panels}
            collapsed={collapsed}
            obscured={false}
            onPanelsChange={setPanels}
            onCollapsedChange={setCollapsed}
          />
        </TooltipProvider>
      )
    }
    const user = userEvent.setup()
    render(<ControlledWorkspace />)
    await waitFor(() =>
      expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
        "data-native-surface",
        primary.surface_id
      )
    )
    const group = document.querySelector('[data-slot="resizable-panel-group"]')
    const handle = screen.getByRole("separator", {
      name: "Resize managed agents pane",
    })
    expect(group).not.toBeNull()
    expect(screen.getByText("No managed agents")).toBeInTheDocument()
    expect(
      screen.queryByLabelText(`Managed agent ${first.id} surface`)
    ).toBeNull()

    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "OpenAI workspace details and actions",
      }),
      { key: "Enter" }
    )
    await user.click(screen.getByRole("menuitem", { name: "Expand agents" }))
    expect(
      screen.getByRole("separator", { name: "Resize managed agents pane" })
    ).toBe(handle)
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 })
    expect(
      document.querySelectorAll("[data-native-resize-preview]")
    ).toHaveLength(1)
    fireEvent.pointerCancel(window, { button: 0, pointerId: 1 })

    withChild = true
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    expect(
      await screen.findByLabelText(`Managed agent ${first.id} surface`)
    ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
    expect(document.querySelector('[data-slot="resizable-panel-group"]')).toBe(
      group
    )
    expect(
      screen.getByRole("separator", { name: "Resize managed agents pane" })
    ).toBe(handle)

    withChild = false
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    await waitFor(() =>
      expect(
        screen.queryByLabelText(`Managed agent ${first.id} surface`)
      ).toBeNull()
    )
    expect(screen.getByText("No managed agents")).toBeInTheDocument()
    expect(document.querySelector('[data-slot="resizable-panel-group"]')).toBe(
      group
    )
    expect(
      screen.getByRole("separator", { name: "Resize managed agents pane" })
    ).toBe(handle)
  })
  it("only presents actual managed executions with canonical acquired surfaces", () => {
    expect(projectOpenAIChildren([first, second], [], [])).toEqual([])
    const primary: DesktopAgentSurface = {
      ...firstSurface,
      surface_id: "surface_primary",
      owner: "launcher_primary",
    }
    expect(projectOpenAIChildren([first, second], [primary], [])).toEqual([])
    expect(projectOpenAIChildren([first, second], [firstSurface], [])).toEqual([
      { agent: first, surfaceId: firstSurface.surface_id, live: true },
    ])
  })

  it("removes finished, idle, and detached agents from the native fanout even if surfaces remain", () => {
    const acquired = { ...firstSurface, agent_id: second.id }
    for (const state of [
      "idle",
      "completion_pending",
      "completed",
      "partial",
      "blocked",
      "cancelled",
      "failed",
      "expired",
    ]) {
      expect(
        projectOpenAIChildren([{ ...second, state }], [acquired], [])
      ).toEqual([])
    }
    expect(
      projectOpenAIChildren(
        [{ ...second, state: "working" }],
        [{ ...acquired, state: "released" }],
        []
      )
    ).toEqual([])
    expect(projectOpenAIChildren([], [acquired], [])).toEqual([])
    expect(
      projectOpenAIChildren([{ ...second, state: "starting" }], [acquired], [])
    ).toEqual([
      {
        agent: { ...second, state: "starting" },
        surfaceId: acquired.surface_id,
        live: true,
      },
    ])
  })

  it("hiding tabs is presentation-only and never creates or cancels a managed agent", () => {
    expect(projectOpenAIChildren([first], [firstSurface], [first.id])).toEqual(
      []
    )
  })

  it("keeps many managed agent tabs in a shrink-to-fit strip without scrolling", async () => {
    const manyAgents = Array.from({ length: 9 }, (_, index) => ({
      ...first,
      id: `agent_${index.toString(16).padStart(16, "0")}`,
      title: `Audit scope ${index + 1}`,
    }))
    const manySurfaces = manyAgents.map((agent) => ({
      ...firstSurface,
      agent_id: agent.id,
      surface_id: `surface_${agent.id.slice(6)}`,
    }))
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_many_agents",
      run_id: "run_many_agents",
      connection_generation: 1,
      synchronized: true,
      agents: manyAgents,
      surfaces: manySurfaces,
    })

    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_many_agents"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )

    await expectAgentCount(9)
    const tablist = screen.getByRole("tablist")
    expect(tablist.closest('[data-slot="scroll-area"]')).toBeNull()
    expect(tablist).toHaveClass("overflow-hidden")
    expect(
      tablist.closest('[data-slot="managed-agent-tab-strip"]')
    ).toHaveClass("min-w-0")
    expect(screen.getAllByRole("tab")).toHaveLength(9)

    await user.click(screen.getByRole("tab", { name: /Audit scope 9/ }))
    expect(screen.getByRole("tab", { name: /Audit scope 9/ })).toHaveAttribute(
      "data-state",
      "active"
    )
    expect(
      screen.getByLabelText(`Managed agent ${manyAgents[8].id} surface`)
    ).toBeInTheDocument()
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
    await expectAgentCount(1)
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

  it("updates a running agent tab when its ChatGPT title arrives without remounting the surface", async () => {
    let title: string | undefined
    vi.mocked(readDesktopOpenAIState).mockImplementation(async () => ({
      target_id: "target_title",
      run_id: "run_title",
      connection_generation: 1,
      synchronized: true,
      agents: [{ ...first, title }],
      surfaces: [firstSurface],
    }))
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_title"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const originalTab = await screen.findByRole("tab", { name: /abcdef/ })
    const surface = screen.getByLabelText(`Managed agent ${first.id} surface`)
    expect(originalTab).toHaveAttribute("aria-label", "abcdef")
    expect(originalTab).not.toHaveAttribute("title")

    title = "  Investigate native approval overlay layering  "
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    const namedTab = await screen.findByRole("tab", {
      name: /Investigate native approval overlay layering/,
    })
    expect(namedTab).toBe(originalTab)
    expect(namedTab).toHaveAttribute(
      "aria-label",
      "Investigate native approval overlay layering"
    )
    expect(screen.getByLabelText(`Managed agent ${first.id} surface`)).toBe(
      surface
    )

    title = "  "
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    expect(await screen.findByRole("tab", { name: /abcdef/ })).toBe(originalTab)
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
      agents: [first, { ...second, state: "working" }],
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
    await expectAgentCount(2)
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

  it("keeps terminal tabs with acquired surfaces until manually dismissed", async () => {
    const other = {
      ...firstSurface,
      surface_id: "surface_other_active",
      agent_id: second.id,
    }
    const state = {
      target_id: "target_transitions",
      run_id: "run_transitions",
      connection_generation: 1,
      synchronized: true,
      agents: [first, { ...second, state: "working" }],
      surfaces: [
        {
          ...firstSurface,
          surface_id: "surface_primary",
          owner: "launcher_primary" as const,
          agent_id: "",
        },
        firstSurface,
        other,
      ],
    }
    vi.mocked(readDesktopOpenAIState).mockImplementation(async () => ({
      ...state,
    }))
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_transitions"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await expectAgentCount(2)
    await user.click(screen.getByRole("tab", { name: /543210/ }))
    expect(
      screen.getByLabelText(`Managed agent ${second.id} surface`)
    ).toHaveAttribute("data-native-surface", other.surface_id)

    // The backend may retain an acquired WebView briefly after reporting a
    // terminal state. The UI must stop rendering it immediately anyway.
    state.agents = [first, { ...second, state: "failed" }]
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Close agent ${second.id}` })
      ).toBeInTheDocument()
      expect(
        screen.queryByLabelText(`Managed agent ${second.id} surface`)
      ).not.toBeInTheDocument()
    })
    await expectAgentCount(2)

    state.agents = [
      { ...first, state: "completed" },
      { ...second, state: "failed" },
    ]
    await user.click(
      screen.getByRole("button", { name: "Refresh OpenAI workspace" })
    )
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Close agent ${first.id}` })
      ).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole("button", { name: `Close agent ${second.id}` })
    )
    expect(
      screen.queryByRole("tab", { name: /543210/ })
    ).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Close all finished agents" })
    )
    await waitFor(() =>
      expect(screen.getByText("0 sessions")).toBeInTheDocument()
    )
    expect(screen.getByText("MANAGED AGENTS")).toBeInTheDocument()
    expect(
      document.querySelector('[data-slot="resizable-panel-group"]')
    ).not.toBeNull()
    expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
      "data-native-surface",
      "surface_primary"
    )
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(([operation]) => operation === "managed-agent.cancel")
    ).toBe(false)
  })

  it.each([
    "completed",
    "failed",
    "partial",
    "cancelled",
    "blocked",
    "expired",
  ])(
    "retains a %s agent tab after WebView release, preserving running agents",
    async (terminalState) => {
      vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
        async (operation) => {
          if (operation === "managed-agent.get") {
            return {
              id: second.id,
              backend: second.backend,
              workspace_id: second.workspace_id,
              revision: 5,
              result: "# Saved response\n\n**verified**",
              result_format: "markdown",
              state: terminalState,
            } as never
          }
          if (operation === "managed-agent.reasoning") {
            return {
              entries: [
                {
                  agent_id: second.id,
                  attempt_generation: 1,
                  turn: 1,
                  sequence: 1,
                  source: "chatgpt-web",
                  content: "Reasoning retained after WebView release",
                  time: "2026-10-25T00:00:00Z",
                },
              ],
              latest_sequence: 1,
              oldest_sequence: 1,
              history_complete: true,
              terminal: true,
            } as never
          }
          return undefined as never
        }
      )
      const other = {
        ...firstSurface,
        surface_id: "surface_other_active",
        agent_id: second.id,
      }
      const primary = {
        ...firstSurface,
        surface_id: "surface_primary",
        owner: "launcher_primary" as const,
        agent_id: "",
      }
      const state = {
        target_id: "target_release",
        run_id: "run_release",
        connection_generation: 1,
        synchronized: true,
        agents: [first, { ...second, state: "working" }],
        surfaces: [primary, firstSurface, other],
      }
      vi.mocked(readDesktopOpenAIState).mockImplementation(async () => ({
        ...state,
      }))
      const user = userEvent.setup()
      render(
        <TooltipProvider>
          <DesktopOpenAIWorkspace
            phase="connected"
            targetId="target_release"
            panels={{ primary: 65, fanout: 35 }}
            collapsed={false}
            obscured={false}
            onPanelsChange={vi.fn()}
            onCollapsedChange={vi.fn()}
          />
        </TooltipProvider>
      )
      await expectAgentCount(2)
      expect(screen.queryByRole("button", { name: /focus agent/i })).toBeNull()
      await user.click(screen.getByRole("tab", { name: /543210/ }))
      expect(screen.getByRole("tab", { name: /543210/ })).toHaveAttribute(
        "aria-selected",
        "true"
      )

      state.agents = [first, { ...second, state: terminalState }]
      await user.click(
        screen.getByRole("button", { name: "Refresh OpenAI workspace" })
      )
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: `Close agent ${second.id}` })
        ).toBeInTheDocument()
      )
      expect(screen.getByRole("tab", { name: /543210/ })).toHaveAttribute(
        "aria-selected",
        "true"
      )
      await expectAgentCount(2)

      // The terminal notification can arrive before native host cleanup.
      state.surfaces = [primary, firstSurface]
      await user.click(
        screen.getByRole("button", { name: "Refresh OpenAI workspace" })
      )
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: /543210/ })).toBeInTheDocument()
      )
      await expectAgentCount(2)
      expect(
        screen.queryByLabelText(`Managed agent ${second.id} surface`)
      ).toBeNull()
      expect(screen.getByRole("tab", { name: /543210/ })).toHaveAttribute(
        "aria-selected",
        "true"
      )
      expect(
        screen.getByLabelText(`Managed agent ${second.id} inspect`)
      ).toBeInTheDocument()
      expect(
        await screen.findByRole("heading", { name: "Saved response" })
      ).toBeInTheDocument()
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "managed-agent.get",
        { agent_id: second.id },
        false,
        "target_release",
        1,
        "run_release"
      )
      expect(
        vi
          .mocked(invokeDesktopRuntimeOperation)
          .mock.calls.some(
            ([operation]) => operation === "managed-agent.reasoning"
          )
      ).toBe(false)
      await user.click(screen.getByRole("tab", { name: "Reasoning" }))
      expect(screen.getByRole("tab", { name: "Reasoning" })).toHaveAttribute(
        "data-state",
        "active"
      )
      await waitFor(() =>
        expect(
          vi
            .mocked(invokeDesktopRuntimeOperation)
            .mock.calls.some(
              ([operation]) => operation === "managed-agent.reasoning"
            )
        ).toBe(true)
      )
      expect(
        await screen.findByText("Reasoning retained after WebView release")
      ).toBeInTheDocument()
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "managed-agent.reasoning",
        { agent_id: second.id, after_sequence: 0, timeout_ms: 1500 },
        false,
        "target_release",
        1,
        "run_release"
      )
      await user.click(screen.getByRole("tab", { name: "Result" }))
      expect(
        await screen.findByRole("heading", { name: "Saved response" })
      ).toBeInTheDocument()
      await user.click(screen.getByRole("tab", { name: /abcdef/ }))
      expect(
        await screen.findByLabelText(`Managed agent ${first.id} surface`)
      ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
      await user.click(screen.getByRole("tab", { name: /543210/ }))
      expect(
        await screen.findByLabelText(`Managed agent ${second.id} inspect`)
      ).toBeInTheDocument()

      // Previously observed terminal history outlives the stream row;
      // vanished running agents are still removed.
      state.agents = []
      state.surfaces = [primary, firstSurface]
      await user.click(
        screen.getByRole("button", { name: "Refresh OpenAI workspace" })
      )
      await waitFor(() =>
        expect(screen.getByText("1 sessions")).toBeInTheDocument()
      )
      expect(screen.queryByRole("tab", { name: /abcdef/ })).toBeNull()
      await user.click(
        screen.getByRole("button", { name: `Close agent ${second.id}` })
      )
      await expectAgentCount(0)
      expect(screen.getByText("MANAGED AGENTS")).toBeInTheDocument()
      expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
        "data-native-surface",
        "surface_primary"
      )
    }
  )

  it("opens the Desktop primary WebView on explicit sign-in and waits for verified status", async () => {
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
    let loggedIn = false
    const loginPending = new Promise<DesktopChatGPTStatus>((resolve) => {
      finishLogin = resolve
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.login") {
          const result = await loginPending
          loggedIn = true
          return result as never
        }
        // Go reports the post-login detailed state on the follow-up read.
        if (loggedIn)
          return {
            ...status,
            state: "ready",
            desktop_profile_ready: true,
            authenticated: true,
          } as never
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
    // An unverified profile is never signed in without an explicit click.
    await screen.findByRole("button", { name: "Sign in to ChatGPT" })
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toBe(false)
    await user.click(screen.getByRole("button", { name: "Sign in to ChatGPT" }))
    // Nothing is sent until the operator confirms.
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toBe(false)
    await user.click(
      await screen.findByRole("button", { name: "Open sign-in" })
    )
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "integration.chatgpt-web.login",
        {},
        true,
        "target_login",
        1,
        "run_login"
      )
    )
    // Native sign-in UI and the header already communicate this condition.
    expect(toast.info).not.toHaveBeenCalledWith(
      expect.stringMatching(/Complete sign-in in the primary Desktop WebView/),
      expect.objectContaining({ id: "desktop-openai-sign-in" })
    )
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
    expect(await screen.findByText("Connected")).toBeInTheDocument()
    const statusBadge = screen
      .getByText("Connected")
      .closest('[data-slot="badge"]')
    const chatGPTBadge = screen
      .getByText("ChatGPT")
      .closest('[data-slot="badge"]')
    expect(statusBadge?.nextElementSibling).toBe(chatGPTBadge)
    expect(statusBadge).toHaveClass("h-5")
    expect(chatGPTBadge).toHaveClass("h-5")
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

  it("shows sign-in progress and cancels a pending login without reporting an error", async () => {
    const status: DesktopChatGPTStatus = {
      enabled: true,
      state: "needs_login",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: false,
      desktop_primary_attached: false,
      authenticated: false,
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_cancel",
      run_id: "run_cancel",
      connection_generation: 1,
      synchronized: true,
      agents: [],
      surfaces: [] as DesktopAgentSurface[],
    })
    let rejectLogin!: (reason: Error) => void
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.login")
          return new Promise((_, reject) => {
            rejectLogin = reject
          })
        return status as never
      }
    )
    vi.mocked(cancelDesktopChatGPTLogin).mockImplementation(async () => {
      rejectLogin(new Error("ChatGPT sign-in was cancelled"))
      return true
    })
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_cancel"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await user.click(
      await screen.findByRole("button", { name: "Sign in to ChatGPT" })
    )
    await user.click(
      await screen.findByRole("button", { name: "Open sign-in" })
    )
    expect(
      await screen.findByText("Waiting for ChatGPT sign-in")
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Cancel sign-in" }))
    await waitFor(() =>
      expect(cancelDesktopChatGPTLogin).toHaveBeenCalledTimes(1)
    )
    await waitFor(() =>
      expect(
        screen.queryByText("Waiting for ChatGPT sign-in")
      ).not.toBeInTheDocument()
    )
    expect(screen.queryByText(/was cancelled/i)).not.toBeInTheDocument()
  })

  it("does not restart automatic restore after the operator cancels it", async () => {
    const status: DesktopChatGPTStatus = {
      enabled: true,
      state: "ready",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: true,
      desktop_primary_attached: false,
      authenticated: true,
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_norestore",
      run_id: "run_norestore",
      connection_generation: 1,
      synchronized: true,
      agents: [],
      surfaces: [] as DesktopAgentSurface[],
    })
    let rejectLogin!: (reason: Error) => void
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.login")
          return new Promise((_, reject) => {
            rejectLogin = reject
          })
        return status as never
      }
    )
    vi.mocked(cancelDesktopChatGPTLogin).mockImplementation(async () => {
      rejectLogin(new Error("ChatGPT sign-in was cancelled"))
      return true
    })
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_norestore"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await user.click(
      await screen.findByRole("button", { name: "Cancel sign-in" })
    )
    await waitFor(() => expect(cancelDesktopChatGPTLogin).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.filter(
          ([operation]) => operation === "integration.chatgpt-web.login"
        )
    ).toHaveLength(1)
  })

  it("retries a missing persisted WebView after an attachment failure without user interaction", async () => {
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
      target_id: "target_retry",
      run_id: "run_retry",
      connection_generation: 4,
      synchronized: true,
      agents: [],
      surfaces: [] as DesktopAgentSurface[],
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue(state)
    let restoreCalls = 0
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.status")
          return status as never
        if (operation === "integration.chatgpt-web.login") {
          restoreCalls += 1
          if (restoreCalls === 1)
            throw new Error("native WebView temporarily unavailable")
          status.desktop_primary_attached = true
          state.surfaces = [
            {
              surface_id: "surface_retry",
              owner: "launcher_primary",
              agent_id: "",
              workspace_id: "",
              state: "acquired",
            },
          ]
          return status as never
        }
        return undefined as never
      }
    )
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_retry"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await waitFor(() => expect(restoreCalls).toBe(2), { timeout: 6000 })
    await waitFor(() =>
      expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
        "data-native-surface",
        "surface_retry"
      )
    )
    expect(restoreCalls).toBe(2)
  })

  it("reopens a primary WebView released after it was already attached to this runtime", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval")
    const status: DesktopChatGPTStatus = {
      enabled: true,
      state: "ready",
      surface_provider: "desktop",
      desktop_host_available: true,
      desktop_profile_ready: true,
      desktop_primary_attached: true,
      authenticated: true,
    }
    const state = {
      target_id: "target_reacquire",
      run_id: "run_reacquire",
      connection_generation: 2,
      synchronized: true,
      agents: [],
      surfaces: [
        {
          surface_id: "surface_original",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired" as const,
        },
      ] as DesktopAgentSurface[],
    }
    vi.mocked(readDesktopOpenAIState).mockImplementation(async () => ({
      ...state,
    }))
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        if (operation === "integration.chatgpt-web.status")
          return { ...status } as never
        if (operation === "integration.chatgpt-web.login") {
          status.desktop_primary_attached = true
          state.surfaces = [
            {
              surface_id: "surface_recovered",
              owner: "launcher_primary",
              agent_id: "",
              workspace_id: "",
              state: "acquired",
            },
          ]
          return { ...status } as never
        }
        return undefined as never
      }
    )
    const view = render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_reacquire"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    try {
      await waitFor(() =>
        expect(
          screen.getByLabelText("Primary ChatGPT surface")
        ).toHaveAttribute("data-native-surface", "surface_original")
      )
      const logins = () =>
        vi
          .mocked(invokeDesktopRuntimeOperation)
          .mock.calls.filter(
            ([operation]) => operation === "integration.chatgpt-web.login"
          )
      expect(logins()).toHaveLength(0)

      // Simulate the two existing runtime/status polls observing a native
      // release after the surface had already been shown successfully.
      state.surfaces = []
      status.desktop_primary_attached = false
      const pollState = intervalSpy.mock.calls.find(
        ([, delay]) => delay === 1200
      )?.[0]
      const pollStatus = intervalSpy.mock.calls.findLast(
        ([, delay]) => delay === 5000
      )?.[0]
      expect(pollState).toBeDefined()
      expect(pollStatus).toBeDefined()
      await act(async () => {
        if (typeof pollState === "function") pollState()
        await Promise.resolve()
      })
      await waitFor(() =>
        expect(
          screen.getByLabelText("Primary ChatGPT surface")
        ).toHaveAttribute("data-native-surface", "unattached")
      )
      await act(async () => {
        if (typeof pollStatus === "function") pollStatus()
        await Promise.resolve()
      })
      await waitFor(() => expect(logins()).toHaveLength(1))
      await waitFor(() =>
        expect(
          screen.getByLabelText("Primary ChatGPT surface")
        ).toHaveAttribute("data-native-surface", "surface_recovered")
      )
    } finally {
      view.unmount()
      intervalSpy.mockRestore()
    }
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
    expect(await screen.findByText("Connected")).toBeInTheDocument()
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
    expect(await screen.findByText("Connected")).toBeInTheDocument()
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
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "OpenAI workspace details and actions",
      }),
      { key: "Enter" }
    )
    expect(await screen.findByText("Verifying session")).toBeInTheDocument()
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
    let loggedIn = false
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation) => {
        const ready = {
          ...status,
          state: "ready",
          desktop_profile_ready: true,
          authenticated: true,
        }
        if (operation === "integration.chatgpt-web.login") {
          loggedIn = true
          return ready as never
        }
        return (loggedIn ? ready : status) as never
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
    expect(await screen.findByText("Connected")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", {
        name: /Sign in to ChatGPT|Checking ChatGPT sign-in/i,
      })
    ).not.toBeInTheDocument()
  })
  it("remounts target-bound OpenAI state without leaking native child tabs across target switches", async () => {
    const primaryFor = (id: string): DesktopAgentSurface => ({
      surface_id: id,
      owner: "launcher_primary",
      agent_id: "",
      workspace_id: "",
      state: "acquired",
    })
    const stateA: Awaited<ReturnType<typeof readDesktopOpenAIState>> = {
      target_id: "target_one",
      run_id: "run_one",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [primaryFor("primary_one"), firstSurface],
    }
    const stateB: Awaited<ReturnType<typeof readDesktopOpenAIState>> = {
      target_id: "target_two",
      run_id: "run_two",
      connection_generation: 2,
      synchronized: true,
      agents: [],
      surfaces: [primaryFor("primary_two")],
    }
    let active = stateA
    vi.mocked(readDesktopOpenAIState).mockImplementation(async () => active)
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockReset()
      .mockResolvedValue(undefined)

    const renderTarget = (targetId: string) => (
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId={targetId}
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    const view = render(renderTarget("target_one"))
    await waitFor(() =>
      expect(
        screen.getByLabelText("Managed agent " + first.id + " surface")
      ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
    )
    active = stateB
    view.rerender(renderTarget("target_two"))
    await waitFor(() =>
      expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
        "data-native-surface",
        "primary_two"
      )
    )
    expect(
      screen.queryByLabelText("Managed agent " + first.id + " surface")
    ).not.toBeInTheDocument()

    active = stateA
    view.rerender(renderTarget("target_one"))
    await waitFor(() =>
      expect(
        screen.getByLabelText("Managed agent " + first.id + " surface")
      ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
    )
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.some(([operation]) => operation === "managed-agent.cancel")
    ).toBe(false)
    view.unmount()
  })
})
