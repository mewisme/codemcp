import { render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { tabsCutOf } from "@/lib/keyframery/adapters/tabs"

import { KeyframeryTabsProvider } from "./tabs-provider"

function fixture() {
  return (
    <KeyframeryTabsProvider>
      <Tabs defaultValue="first">
        <TabsList>
          <TabsTrigger value="first">First</TabsTrigger>
          <TabsTrigger value="second">Second</TabsTrigger>
        </TabsList>
        <TabsContent value="first">First content</TabsContent>
        <TabsContent value="second">Second content</TabsContent>
      </Tabs>
    </KeyframeryTabsProvider>
  )
}

const originalAnimate = Element.prototype.animate
const originalMatchMedia = window.matchMedia

afterEach(() => {
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: originalAnimate,
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: originalMatchMedia,
  })
})

describe("KeyframeryTabsProvider", () => {
  it("activates the shared tab cut for every tablist in Admin Web and Mini App", async () => {
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: vi.fn(() => ({ finished: Promise.resolve(), cancel: vi.fn() })),
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    })
    const { container, unmount } = render(fixture())
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute("data-kf")
    )
    const root = container.querySelector('[data-slot="tabs"]')
    expect(root).not.toBeNull()
    expect(tabsCutOf(root!)).toBe("fade")
    expect(document.documentElement).toHaveAttribute("data-kf-dialog", "none")
    unmount()
    expect(document.documentElement).not.toHaveAttribute("data-kf")
  })

  it("respects operating-system reduced motion", async () => {
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: vi.fn(),
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    })
    render(fixture())
    await waitFor(() =>
      expect(document.documentElement).not.toHaveAttribute("data-kf")
    )
  })
})
