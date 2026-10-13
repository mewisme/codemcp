import { House, RefreshCw, Sun } from "lucide-react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  type DesktopCommand,
  parseCommandPrefix,
  persistCommandIds,
  readCommandIds,
  searchDesktopCommands,
  toggleCommandPinned,
  updateCommandRecent,
} from "./command-center-model"

const commands: DesktopCommand[] = [
  {
    id: "page:home",
    label: "Home",
    description: "Dashboard and overview",
    category: "pages",
    icon: House,
    run: vi.fn(),
  },
  {
    id: "action:refresh",
    label: "Refresh runtime",
    description: "Discover connections",
    keywords: ["reconnect", "targets"],
    category: "actions",
    icon: RefreshCw,
    run: vi.fn(),
  },
  {
    id: "preference:theme",
    label: "Light theme",
    description: "Change color scheme",
    category: "preferences",
    icon: Sun,
    run: vi.fn(),
  },
]

describe("Desktop command center model", () => {
  beforeEach(() => window.localStorage.clear())

  it("ranks titles above description and aliases, then applies scopes", () => {
    expect(
      searchDesktopCommands(commands, "all", "runtime").map((item) => item.id)
    ).toEqual(["action:refresh"])
    expect(
      searchDesktopCommands(commands, "actions", "reconnect").map(
        (item) => item.id
      )
    ).toEqual(["action:refresh"])
    expect(searchDesktopCommands(commands, "pages", "refresh")).toEqual([])
    expect(
      searchDesktopCommands(commands, "all", "rfrsh").map((item) => item.id)
    ).toEqual(["action:refresh"])
    expect(searchDesktopCommands(commands, "all", "missing")).toEqual([])
  })

  it("switches scopes using command prefixes", () => {
    expect(parseCommandPrefix("> refresh")).toEqual({
      scope: "actions",
      query: "refresh",
    })
    expect(parseCommandPrefix("/home")).toEqual({
      scope: "pages",
      query: "home",
    })
    expect(parseCommandPrefix("@runtime")).toEqual({
      scope: "runtimes",
      query: "runtime",
    })
    expect(parseCommandPrefix("#theme")).toEqual({
      scope: "preferences",
      query: "theme",
    })
    expect(parseCommandPrefix("runtime")).toBeNull()
  })

  it("deduplicates, caps and persists recent and pinned commands", () => {
    const first = updateCommandRecent([], "page:home")
    expect(updateCommandRecent(first, "page:home")).toEqual(["page:home"])
    expect(
      updateCommandRecent(
        Array.from({ length: 15 }, (_, index) => `${index}`),
        "new"
      )
    ).toHaveLength(8)
    const pinned = toggleCommandPinned([], "action:refresh")
    expect(toggleCommandPinned(pinned, "action:refresh")).toEqual([])
    persistCommandIds("pinned", pinned)
    expect(readCommandIds("pinned")).toEqual(pinned)
    window.localStorage.setItem(
      "codemcp-desktop-command-recent-v1",
      JSON.stringify(["page:home", "page:home", 1, null])
    )
    expect(readCommandIds("recent")).toEqual(["page:home"])
  })
})
