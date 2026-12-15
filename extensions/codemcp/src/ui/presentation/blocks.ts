// The shapes the host and the Control Center page exchange. Types only, no imports of runtime code, so the page bundle and
// the host share one definition.
import type { FormResult, FormCancel, FormPick, FormPicked, FormSubmit, ResolvedForm } from "../forms/types.js";
import type { ActionId, Button, Route } from "./actions.js";
import type { DialogAnswer, DialogHostMessage } from "../dialog-types.js";

/** The forms a page shows, by form id, as the host resolved them just before the page was built. */
export type Forms = ReadonlyMap<string, ResolvedForm>;

export type Tone = "ok" | "warn" | "error" | "neutral";

export interface Badge { label: string; tone: Tone; icon: string }

export interface Card { title: string; status: string; tone: Tone; icon: string; text?: string; route: Route }

export interface ItemSection {
  title: string;
  status?: Badge;
  text?: string;
  meta?: string[];
  actions?: Button[];
  /** Settings that matter less: shown folded under the section, as facts with their own buttons. */
  more?: { summary: string; facts: { k: string; v: string }[]; actions: Button[] };
}

export interface Item {
  id: string;
  title: string;
  subtitle?: string;
  status?: Badge;
  meta?: string[];
  text?: string;
  actions?: Button[];
  /** Opens the details of this item (an in-page action, never a command). */
  select?: Button;
  selected?: boolean;
  /** A transfer the host is measuring: `value` is 0..100 of bytes really received; `text` says it in words. */
  progress?: { value: number; text: string };
  /** Parts of the card, each with its own heading, state and buttons (the account of a web backend, its connector), drawn under the item's text in order. */
  sections?: ItemSection[];
}

/** A table cell: words always, an icon and a tone only as extra cues. */
export interface Cell { text: string; icon?: string; tone?: Tone; strong?: boolean }

export interface GridRow {
  id: string;
  cells: Cell[];
  /** Opens the details of this row (an in-page action, never a command). Drawn on the first cell. */
  select?: Button;
  selected?: boolean;
  actions?: Button[];
}

export type Block =
  | { t: "heading"; text: string; level: 2 | 3 }
  | { t: "text"; text: string; tone?: Tone; small?: boolean }
  | { t: "banner"; tone: Tone; icon: string; title: string; text?: string; actions?: Button[] }
  | { t: "cards"; label: string; items: Card[] }
  | { t: "metrics"; label: string; items: { label: string; value: string; icon?: string; tone?: Tone }[] }
  | { t: "list"; label: string; items: Item[]; layout?: "rows" | "tiles"; /** Full-width, responsive action buttons inside attention/workspace cards. */ actionLayout?: "card"; empty?: { title: string; text: string; actions?: Button[] } }
  | { t: "split"; label: string; primary: Block[]; detail: Block[] }
  | { t: "settingsGroups"; query: string; /** The search box: drawn in the same card as the category list. */ head: Block[]; groups: { id: string; title: string; forms: ResolvedForm[] }[] }
  | { t: "facts"; items: { k: string; v: string }[] }
  | { t: "buttons"; label: string; items: Button[]; layout?: "equal" | "related" | "fluid" }
  | { t: "disclosure"; summary: string; blocks: Block[]; open?: boolean }
  | { t: "filters"; label: string; /** Drawn as section tabs (a line under the active one) instead of filter chips: the choices are pages, not a filter. */ tabs?: true; items: { label: string; count?: number; action: ActionId; target: string; active: boolean }[] }
  | { t: "steps"; label: string; items: string[]; bullets?: boolean }
  /** Preformatted plain text (a result, a reply): drawn as text, never as markup; the host has already neutralised control characters. */
  | { t: "pre"; label: string; text: string }
  | { t: "terms"; items: { term: string; text: string }[] }
  | { t: "table"; label: string; head: string[]; rows: (string | Cell)[][] }
  | { t: "grid"; label: string; head: string[]; rows: GridRow[]; /** Index of the column to emphasise (the current one). */ highlightCol?: number; /** Disable pagination for concise reference inventories; all rows are displayed. */ pagination?: boolean; empty?: { title: string; text: string }; /** Density hint for shorter grids; both compact and regular grids keep readable column minimums and horizontal scroll. */ compact?: boolean; /** Prefer roomier one-line columns for log-like data (all table cells remain on one line). */ nowrap?: boolean; /** The rows are only the newest part of a longer list the host keeps: `total` rows exist, and `more` is sent when the person pages past what is loaded. Filtering and sorting belong to the host then (the grid offers neither). */ remote?: { total: number; more: Button }; /** Rows whose cell in column `col` is one of `values` start hidden by that column's filter; the person can show them again. */ hideByDefault?: { col: number; values: string[] } }
  | { t: "radios"; label: string; hint?: string; action: ActionId; items: { id: string; label: string; text: string; checked: boolean }[] }
  | { t: "search"; label: string; value: string }
  /** An editable form the host described (values, constraints, where each value comes from); never carries a secret value. */
  | { t: "form"; form: ResolvedForm }
  /** A short non-secret value with a Copy button (a hostname, an example address). */
  | { t: "copy"; label: string; text: string; /** A bearer value (a pairing code): drawn but not read aloud by default, copyable with the button. */ concealed?: boolean }
  /** A picture of a QR code as the host verified it (plain svg only); the page shows it as an image, never as markup. */
  | { t: "qr"; label: string; svg: string }
  /** A live "expires in" text counted down by the page from an absolute time. */
  | { t: "countdown"; label: string; expiresAtMs: number }
  /** Counts the host computed from what the page lists (never invented): `donut` splits a total into outcomes, `shares` ranks parts of a whole in one stacked bar. `summary` says the same in words. */
  | { t: "chart"; kind: "donut" | "shares"; label: string; summary: string; items: { label: string; value: number; tone: Tone }[] }
  /** A chronology: one entry per recorded step, oldest first, each with its own time, state and icon. */
  | { t: "timeline"; label: string; items: { title: string; time: string; status?: string; tone: Tone; icon: string }[]; empty?: { title: string; text: string } }
  | { t: "tabs"; label: string; items: { label: string; route: Route; active: boolean }[] };

export interface NavItem { route: Route; label: string; icon: string; active: boolean; badge?: number; badgeLabel?: string }
export interface NavGroup { label: string; items: NavItem[] }

export interface Page { route: Route; title: string; blocks: Block[] }

export interface Shell {
  headline: string;
  tone: Tone;
  /** One chip per entity in the header; the same summaries the sidebar shows. */
  chips: { label: string; status: string; tone: Tone; icon: string; route: Route }[];
  /** Grouped destinations (Core, Integrations, Advanced); exactly one item is current. */
  nav: NavGroup[];
  /** The shell of a details tab: only the page, no header, no navigation. */
  detail?: true;
}

export type HostMessage =
  | { type: "state"; seq: number; shell: Shell; page: Page }
  | { type: "notice"; level: "info" | "error"; text: string }
  | FormResult
  | FormPicked
  | DialogHostMessage;

export type WebviewMessage =
  | { type: "ready" }
  | { type: "navigate"; route: Route }
  | { type: "action"; action: ActionId; target?: string }
  | { type: "filter"; value: string }
  | FormSubmit
  | FormCancel
  | FormPick
  | DialogAnswer;