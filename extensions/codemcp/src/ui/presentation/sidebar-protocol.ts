// What crosses between the sidebar page and the host. The page is given labels and opaque action keys, never commands or
// arguments, and can answer only "I am ready" or "the person pressed this key". No imports from the host: the page uses the types.
import type { Tone } from "./blocks.js";

export interface SidebarAction {
  /** Opaque to the page: the host looks it up in the model it posted last. */
  key: string;
  label: string;
  /** Icon name. */
  icon: string;
  danger?: boolean;
  /** Where a row's button sits: under the row (the one thing to do), beside its second line, as an icon, or only on hover and focus. */
  show?: "block" | "inline" | "icon" | "hover";
}

export interface SidebarRow {
  /** Stable across updates: the page keys rows and keeps focus by it. */
  id: string;
  /** A one-line fact, the workspace's own identity, or a two-line chat task. */
  kind: "fact" | "identity" | "item";
  /** Icon naming what the row is; the state has its own glyph. */
  lead?: string;
  /** The row's button already says the state: it is read out, not shown. */
  quiet?: true;
  /** The agent or provider id the row stands for. */
  ref?: string;
  title: string;
  status: string;
  /** Second line: who, which attempt. */
  meta?: string;
  tooltip: string;
  icon: string;
  tone: Tone;
  /** Key of the action of clicking the row (it only navigates). */
  open: string;
  /** Visible actions; the first is the primary next step. */
  buttons: SidebarAction[];
  /** The overflow menu, also opened by right-click. */
  menu: SidebarAction[];
  /** Accessible name of the overflow button. */
  menuLabel: string;
}

export interface SidebarGroup { id: "attention" | "active" | "recent"; title: string; rows: SidebarRow[] }

export interface SidebarView {
  header: { title: string; open: SidebarAction; menu: SidebarAction[]; menuLabel: string };
  workspace: { title: string; rows: SidebarRow[] };
  tasks: { title: string; help?: SidebarAction; notice?: { title: string; text: string; icon: string; tone: Tone; action?: SidebarAction }; groups: SidebarGroup[]; more?: SidebarAction };
  accounts: { title: string; rows: SidebarRow[] };
  /** Read politely by screen readers when it changes. */
  announcement: string;
}

export type SidebarHostMessage = { type: "model"; view: SidebarView };
export type SidebarPageMessage = { type: "ready" } | { type: "action"; key: string };

/** Strict: exactly the two shapes, nothing extra. */
export function decodeSidebarMessage(raw: unknown): SidebarPageMessage | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const type: unknown = Reflect.get(raw, "type");
  const size = Object.keys(raw).length;
  if (type === "ready" && size === 1) return { type };
  const key: unknown = Reflect.get(raw, "key");
  return type === "action" && size === 2 && typeof key === "string" && key.length <= 400 ? { type, key } : undefined;
}
