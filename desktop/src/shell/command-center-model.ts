import type { LucideIcon } from "lucide-react"

export type CommandScope =
  "all" | "pages" | "actions" | "runtimes" | "preferences"
export type CommandCategory = Exclude<CommandScope, "all">

export type DesktopCommand = {
  id: string
  label: string
  description: string
  category: CommandCategory
  icon: LucideIcon
  keywords?: string[]
  active?: boolean
  run: () => void
}

export const commandScopeLabels: Record<CommandScope, string> = {
  all: "All",
  pages: "Pages",
  actions: "Actions",
  runtimes: "Runtimes",
  preferences: "Settings",
}

export const commandCategoryLabels: Record<CommandCategory, string> = {
  pages: "Navigation",
  actions: "Quick actions",
  runtimes: "Runtime targets",
  preferences: "Preferences",
}

const recentStorageKey = "codemcp-desktop-command-recent-v1"
const pinnedStorageKey = "codemcp-desktop-command-pinned-v1"
const maxRecent = 8

export function readCommandIds(kind: "recent" | "pinned"): string[] {
  try {
    const raw = window.localStorage.getItem(
      kind === "recent" ? recentStorageKey : pinnedStorageKey
    )
    const parsed: unknown = JSON.parse(raw ?? "null")
    if (!Array.isArray(parsed)) return []
    return [
      ...new Set(
        parsed.filter(
          (value): value is string =>
            typeof value === "string" && value.length > 0 && value.length < 120
        )
      ),
    ].slice(0, kind === "recent" ? maxRecent : 32)
  } catch {
    return []
  }
}

export function persistCommandIds(kind: "recent" | "pinned", ids: string[]) {
  try {
    window.localStorage.setItem(
      kind === "recent" ? recentStorageKey : pinnedStorageKey,
      JSON.stringify(ids)
    )
  } catch {
    // Private browsing or storage restrictions do not block commands.
  }
}

export function updateCommandRecent(ids: string[], id: string) {
  return [id, ...ids.filter((item) => item !== id)].slice(0, maxRecent)
}

export function toggleCommandPinned(ids: string[], id: string) {
  return ids.includes(id)
    ? ids.filter((item) => item !== id)
    : [...ids, id].slice(0, 32)
}

function searchable(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
}

function fuzzyLabelScore(label: string, term: string) {
  if (term.length < 3) return 0
  const candidate = label.replace(/[^a-z0-9]/g, "")
  let matched = 0
  let first = -1
  let last = -1
  for (
    let index = 0;
    index < candidate.length && matched < term.length;
    index++
  ) {
    if (candidate[index] !== term[matched]) continue
    if (first < 0) first = index
    last = index
    matched++
  }
  if (matched !== term.length || last - first + 1 > term.length * 3) return 0
  return Math.max(1, 9 - (last - first + 1 - term.length))
}

/** Stable lexical ranking; exact titles outrank descriptions and keywords. */
export function commandSearchScore(command: DesktopCommand, query: string) {
  const terms = searchable(query).trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return 1
  const label = searchable(command.label)
  const description = searchable(command.description)
  const keywords = searchable(command.keywords?.join(" ") ?? "")
  let score = 0
  for (const term of terms) {
    if (label === term) score += 100
    else if (label.startsWith(term)) score += 60
    else if (label.includes(term)) score += 40
    else if (keywords.includes(term)) score += 20
    else if (description.includes(term)) score += 10
    else {
      const fuzzy = fuzzyLabelScore(label, term)
      if (!fuzzy) return 0
      score += fuzzy
    }
  }
  return score
}

export function searchDesktopCommands(
  commands: DesktopCommand[],
  scope: CommandScope,
  query: string
) {
  return commands
    .map((command, index) => ({
      command,
      index,
      score:
        scope !== "all" && command.category !== scope
          ? 0
          : commandSearchScore(command, query),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.command)
}

export function parseCommandPrefix(value: string) {
  const prefix = value.charAt(0)
  const scopes: Record<string, CommandScope> = {
    ">": "actions",
    "/": "pages",
    "@": "runtimes",
    "#": "preferences",
  }
  return scopes[prefix]
    ? { scope: scopes[prefix], query: value.slice(1).trimStart() }
    : null
}
