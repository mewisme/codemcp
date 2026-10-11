import { expect, type Locator, type Page } from "@playwright/test"

export async function installMiniAppMocks(page: Page) {
  await page.route("https://telegram.org/js/telegram-web-app.js*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "/* Telegram SDK replaced by the deterministic browser fixture. */",
    })
  )
  await page.addInitScript(() => {
    const callbacks = new Map<string, Set<(...args: unknown[]) => void>>()
    const button = () => {
      let click: (() => void) | null = null
      const value = {
        isVisible: false,
        isActive: true,
        setText() {
          return value
        },
        show() {
          value.isVisible = true
          return value
        },
        hide() {
          value.isVisible = false
          return value
        },
        enable() {
          value.isActive = true
          return value
        },
        disable() {
          value.isActive = false
          return value
        },
        showProgress() {
          return value
        },
        hideProgress() {
          return value
        },
        setParams() {
          return value
        },
        onClick(callback: () => void) {
          click = callback
          return value
        },
        offClick(callback: () => void) {
          if (click === callback) click = null
          return value
        },
        trigger() {
          click?.()
        },
      }
      return value
    }
    const backButton = button()
    const mainButton = button()
    const secondaryButton = button()
    const settingsButton = button()

    window.Telegram = {
      WebApp: {
        initData: "signed-browser-fixture",
        isActive: true,
        colorScheme: "light",
        get viewportHeight() {
          return window.innerHeight
        },
        get viewportStableHeight() {
          return window.innerHeight
        },
        safeAreaInset: { top: 0, right: 0, bottom: 0, left: 0 },
        contentSafeAreaInset: { top: 0, right: 0, bottom: 0, left: 0 },
        ready() {},
        expand() {},
        enableVerticalSwipes() {},
        disableVerticalSwipes() {},
        showConfirm(_message, callback) {
          callback?.(true)
        },
        onEvent(event, callback) {
          const values = callbacks.get(event) ?? new Set()
          values.add(callback)
          callbacks.set(event, values)
        },
        offEvent(event, callback) {
          callbacks.get(event)?.delete(callback)
        },
        BackButton: backButton,
        MainButton: mainButton,
        SecondaryButton: secondaryButton,
        SettingsButton: settingsButton,
        HapticFeedback: { impactOccurred() {} },
      },
    }

    type Listener = ((event: MessageEvent<string>) => void) | null
    class FixtureWebSocket {
      static instances: FixtureWebSocket[] = []
      url: string
      readyState = 1
      onmessage: Listener = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null

      constructor(url: string | URL) {
        this.url = String(url)
        FixtureWebSocket.instances.push(this)
        queueMicrotask(() => this.snapshot())
      }

      snapshot() {
        const feed = new URL(this.url).searchParams.get("feed") || "runtime"
        const payload =
          feed === "runtime"
            ? {
                events: Array.from({ length: 30 }, (_, index) => ({
                  sequence: index + 1,
                  timestamp: "2026-10-01T08:00:00Z",
                  level: index === 0 ? "error" : "info",
                  component: "runtime",
                  event:
                    index === 0 ? "runtime.failure" : `runtime.event.${index}`,
                  message:
                    index === 0 ? "Failure fixture" : `Runtime event ${index}`,
                  workspace_id: "ws_fixture",
                  fields: [
                    {
                      key: "long",
                      value: "mini-segment-".repeat(60),
                    },
                  ],
                })),
                total: 30,
                truncated: false,
                latest_sequence: 30,
              }
            : feed === "executions"
              ? {
                  executions: [
                    {
                      id: "exec_fixture",
                      workspace_id: "ws_fixture",
                      tool: "run_command",
                      command: "printf fixture",
                      cwd: "/workspace",
                      started_at: "2026-10-01T08:00:00Z",
                      status: "success",
                      source: "mcp",
                      exit_code: 0,
                    },
                  ],
                  events: [
                    {
                      sequence: 31,
                      execution_id: "exec_fixture",
                      workspace_id: "ws_fixture",
                      type: "completed",
                      status: "success",
                    },
                  ],
                  latest_sequence: 31,
                }
              : {
                  records: [
                    {
                      call_id: "call_fixture",
                      first: {
                        sequence: 32,
                        call_id: "call_fixture",
                        kind: "tool_call",
                        phase: "start",
                        method: "tools/call",
                        source: "mcp",
                        tool: "quality_fixture_tool",
                        workspace_id: "ws_fixture",
                        status: "running",
                        timestamp: "2026-10-01T08:00:00Z",
                      },
                      latest: {
                        sequence: 33,
                        call_id: "call_fixture",
                        kind: "tool_call",
                        phase: "finish",
                        method: "tools/call",
                        source: "mcp",
                        tool: "quality_fixture_tool",
                        workspace_id: "ws_fixture",
                        status: "ok",
                        duration_ms: 12,
                        timestamp: "2026-10-01T08:00:01Z",
                      },
                    },
                  ],
                  events: [],
                  latest_sequence: 33,
                }
        this.onmessage?.(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "snapshot",
              feed,
              latest_sequence: payload.latest_sequence,
              payload,
            }),
          })
        )
      }

      send() {}

      close() {
        if (this.readyState === 3) return
        this.readyState = 3
        queueMicrotask(() => this.onclose?.())
      }
    }

    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      value: FixtureWebSocket,
    })
    Object.assign(window, {
      __closeMiniSocket() {
        FixtureWebSocket.instances.at(-1)?.close()
      },
      __telegramBack() {
        backButton.trigger()
      },
      __telegramMain() {
        mainButton.trigger()
      },
      __telegramSecondary() {
        secondaryButton.trigger()
      },
      __telegramSettings() {
        settingsButton.trigger()
      },
      __telegramDeactivate() {
        for (const callback of callbacks.get("deactivated") ?? []) callback()
      },
      __telegramActivate() {
        for (const callback of callbacks.get("activated") ?? []) callback()
      },
    })
  })

  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === "/api/auth") {
      return route.fulfill({ status: 204, body: "" })
    }
    if (url.pathname === "/api/executions/exec_fixture") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          execution: {
            id: "exec_fixture",
            workspace_id: "ws_fixture",
            tool: "run_command",
            command: "printf fixture",
            requested_command: "printf fixture",
            effective_command: "printf fixture",
            cwd: "/workspace",
            started_at: "2026-10-01T08:00:00Z",
            finished_at: "2026-10-01T08:00:01Z",
            status: "success",
            source: "mcp",
            exit_code: 0,
          },
          stdout: "fixture output\n".repeat(80),
          stderr: "",
          latest_sequence: 31,
        }),
      })
    }
    if (url.pathname === "/api/tool-calls/call_fixture") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sequence: 33,
          call_id: "call_fixture",
          kind: "tool_call",
          phase: "finish",
          method: "tools/call",
          source: "mcp",
          tool: "quality_fixture_tool",
          workspace_id: "ws_fixture",
          status: "ok",
          duration_ms: 12,
          timestamp: "2026-10-01T08:00:01Z",
          request: {
            tool: "quality_fixture_tool",
            arguments: { input: "mini-request-".repeat(50) },
          },
          response: {
            output: "mini-response-".repeat(50),
            rows: Array.from({ length: 80 }, (_, index) => index),
          },
          diagnostic: { redacted: false, truncated: false },
        }),
      })
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    })
  })
}

export async function expectNoViewportOverflow(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <= window.innerWidth + 1 &&
          document.body.scrollWidth <= window.innerWidth + 1
      )
    )
    .toBe(true)
}

export async function expectVerticalOverflow(target: Locator) {
  await expect(target).toBeVisible()
  await expect
    .poll(() =>
      target.evaluate(
        (element) => element.scrollHeight > element.clientHeight + 1
      )
    )
    .toBe(true)
}

export async function tabTo(page: Page, target: Locator, limit = 80) {
  await page.locator("body").click({ position: { x: 1, y: 1 } })
  for (let index = 0; index < limit; index++) {
    await page.keyboard.press("Tab")
    if (await target.evaluate((element) => document.activeElement === element))
      return
  }
  throw new Error("Target was not reachable by keyboard tab navigation")
}
