import type { MiniAppFeed } from "./stream"

export type SelectedItem = { feed: MiniAppFeed; key: string }
export type FilterMode =
  "all" | "running" | "success" | "warn" | "error" | "cancelled"
