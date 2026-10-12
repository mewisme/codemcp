import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { tabsCutOf } from "@/lib/keyframery/adapters/tabs"

import { DesktopMotionSettings } from "./controls"
import {
  defaultDesktopMotion,
  DESKTOP_MOTION_STORAGE_KEY,
  parseDesktopMotionPreferences,
} from "./model"
import { DesktopMotionProvider, useDesktopMotion } from "./state"

function MotionFixture() {
  const { active, preferences, reducedMotion } = useDesktopMotion()
  return (
    <>
      <DesktopMotionSettings />
      <output data-testid="motion-state">
        {preferences.enabled ? "enabled" : "disabled"}:
        {active ? "active" : "inactive"}:{reducedMotion ? "reduced" : "normal"}
      </output>
    </>
  )
}

function media(reduced = false) {
  return {
    matches: reduced,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
}

describe("Desktop Keyframery integration", () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => media())
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Reflect.deleteProperty(Element.prototype, "animate")
    document.documentElement.removeAttribute("data-kf")
  })

  it("validates persisted motion choices and preserves defaults for older installations", () => {
    expect(parseDesktopMotionPreferences(null)).toEqual(defaultDesktopMotion)
    expect(
      parseDesktopMotionPreferences({
        pace: NaN,
        dialog: "__proto__",
        tabs: "invalid",
        icons: "yes",
      })
    ).toEqual(defaultDesktopMotion)
    expect(
      parseDesktopMotionPreferences({
        pace: 1.567,
        drawer: "slide-sink",
        tabs: "whip",
      })
    ).toMatchObject({ pace: 1.57, drawer: "slide-sink", tabs: "whip" })
    expect(parseDesktopMotionPreferences({ pace: 0.1 }).pace).toBe(
      defaultDesktopMotion.pace
    )
    expect(parseDesktopMotionPreferences({ pace: 2.1 }).pace).toBe(
      defaultDesktopMotion.pace
    )
  })

  it("persists independent Standard/Canvas motion controls and restores settings", async () => {
    const user = userEvent.setup()
    render(
      <DesktopMotionProvider>
        <MotionFixture />
      </DesktopMotionProvider>
    )
    expect(screen.getByText("Motion & interactions")).toBeInTheDocument()
    expect(
      screen.getByRole("switch", { name: "Enable UI animations" })
    ).toBeChecked()
    const speed = screen.getByRole("slider", { name: "Animation speed" })
    expect(speed).toHaveAttribute("aria-valuenow", "0.8")
    fireEvent.keyDown(speed, { key: "End" })
    expect(speed).toHaveAttribute("aria-valuenow", "2")
    await user.click(screen.getByRole("switch", { name: "Animated icons" }))
    expect(
      screen.getByRole("switch", { name: "Animated icons" })
    ).not.toBeChecked()
    expect(
      JSON.parse(
        window.localStorage.getItem(DESKTOP_MOTION_STORAGE_KEY) ?? "{}"
      )
    ).toMatchObject({ pace: 2, icons: false, enabled: true })
    await user.click(
      screen.getByRole("switch", { name: "Enable UI animations" })
    )
    expect(screen.getByTestId("motion-state")).toHaveTextContent(
      "disabled:inactive"
    )
    expect(speed).toHaveAttribute("data-disabled")
    await user.click(
      screen.getByRole("button", { name: "Reset motion settings" })
    )
    expect(
      screen.getByRole("switch", { name: "Enable UI animations" })
    ).toBeChecked()
    expect(speed).toHaveAttribute("aria-valuenow", "0.8")
  })

  it("mounts a single global Cuts engine only when WAAPI and motion preferences permit", async () => {
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({
        finished: Promise.resolve(),
        cancel: vi.fn(),
      })),
    })
    const { unmount } = render(
      <DesktopMotionProvider>
        <MotionFixture />
      </DesktopMotionProvider>
    )
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute("data-kf")
    )
    expect(document.documentElement).toHaveAttribute("data-kf-dialog", "fade")
    expect(document.documentElement).toHaveAttribute("data-kf-sheet", "slide")
    expect(document.documentElement).toHaveAttribute("data-kf-tabs", "fade")
    const detailTabs = document.createElement("div")
    detailTabs.setAttribute("data-slot", "tabs")
    expect(tabsCutOf(detailTabs)).toBe("fade")
    detailTabs.setAttribute("data-cut", "none")
    expect(tabsCutOf(detailTabs)).toBe("none")
    expect(parseDesktopMotionPreferences({ tabs: "none" }).tabs).toBe("fade")
    expect(document.documentElement.style.getPropertyValue("--kf-pace")).toBe(
      "0.8"
    )
    unmount()
    expect(document.documentElement).not.toHaveAttribute("data-kf")
    expect(document.documentElement.style.getPropertyValue("--kf-pace")).toBe(
      ""
    )
  })

  it("respects system reduced motion even when persisted animations are enabled", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => media(true))
    )
    render(
      <DesktopMotionProvider>
        <MotionFixture />
      </DesktopMotionProvider>
    )
    expect(screen.getByTestId("motion-state")).toHaveTextContent(
      "enabled:inactive:reduced"
    )
    expect(
      screen.getByText(
        "Motion is suspended by the system Reduce motion preference."
      )
    ).toBeInTheDocument()
    expect(document.documentElement).not.toHaveAttribute("data-kf")
  })

  it("ignores invalid storage and applies cross-window updates without overwriting them", async () => {
    window.localStorage.setItem(DESKTOP_MOTION_STORAGE_KEY, "{broken")
    render(
      <DesktopMotionProvider>
        <MotionFixture />
      </DesktopMotionProvider>
    )
    expect(
      screen.getByRole("slider", { name: "Animation speed" })
    ).toHaveAttribute("aria-valuenow", "0.8")
    fireEvent(
      window,
      new StorageEvent("storage", {
        key: DESKTOP_MOTION_STORAGE_KEY,
        newValue: JSON.stringify({
          enabled: false,
          pace: 1.45,
          dialog: "rack-focus",
        }),
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId("motion-state")).toHaveTextContent(
        "disabled:inactive"
      )
    )
    expect(
      screen.getByRole("slider", { name: "Animation speed" })
    ).toHaveAttribute("aria-valuenow", "1.45")
    expect(window.localStorage.getItem(DESKTOP_MOTION_STORAGE_KEY)).toBe(
      "{broken"
    )
  })
})
