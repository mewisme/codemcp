// The shapes the host and the Control Center page exchange. Types only, no imports of runtime code, so the page bundle and
// the host share one definition.
import type { FormResult, FormCancel, FormPick, FormPicked, FormSubmit, ResolvedForm } from "../forms/types.js";
import type { ActionId, Button, Route } from "./actions.js";
import type { DialogAnswer, DialogHostMessage } from "../dialog-types.js";
import type { TokenEditorModel } from "./tokens-page.js";
import type { TokenSave } from "../tokens-messages.js";
import type { AuthSave } from "../auth-policy-messages.js";
import type { RoutingMessage, RoutingResult, RoutingView } from "../routing/types.js";
import type { EndpointMessage } from "../endpoint-messages.js";
import type { Family } from "../backends.js";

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

/** One line of a list of things: what it is, how it is, and the one thing that can be done with it. */
export interface Row {
  id: string;
  /** An icon drawn in a small tile. */
  icon?: string;
  /** A short monospaced column before the title (a time). */
  lead?: string;
  title: string;
  text?: string;
  status?: Badge;
  /** A quiet word at the right end (where the row leads). */
  aside?: string;
  button?: Button;
  /** More actions at the right end, after `button` (update and remove a stored secret). */
  buttons?: Button[];
  /** A choice list at the right end (the bot language); choosing sends its action with the value as target. */
  picker?: Picker;
  /** An on/off switch at the right end, for a choice that applies at once; flipping it sends the action. */
  toggle?: { on: boolean; label: string; action: ActionId; target?: string };
  /** Unfolded from the start. */
  open?: boolean;
  /** Makes the whole row open something; drawn with a chevron. */
  go?: Button;
  selected?: boolean;
  /** What the row unfolds into: the whole row opens and closes it in the page (no `go` then). */
  body?: Block[];
}

/** One choice list of a toolbar: choosing sends `action` with the chosen value as its target. */
export interface Picker { id: string; label: string; value: string; action: ActionId; options: { value: string; label: string }[] }

export interface Item {
  id: string;
  title: string;
  subtitle?: string;
  status?: Badge;
  meta?: string[];
  text?: string;
  actions?: Button[];
  /** Rarer actions of this item, folded after `actions`. */
  menu?: Button[];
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

/** The authentication switches as the gateway has them saved; unsaved flips live on the page. */
export interface AuthPolicyModel {
  revision: number;
  saved: { requireAuth: boolean; oauth: boolean; bearer: boolean };
  /** Counts the host's answers to Save, so the page knows when to settle its draft. */
  attempt: number;
  /** The last Save was not confirmed: the draft stays. */
  declined?: true;
  error?: string;
  /** Why authentication cannot be turned off now. */
  offBlockers: { key: string; text: string }[];
}

export type Block =
  /** Level 2 is a small section label (with an optional link at its right end); level 3 is a title inside a section. */
  | { t: "heading"; text: string; level: 2 | 3; link?: Button }
  | { t: "rows"; label: string; items: Row[]; empty?: { title: string; text: string } }
  /** A raised panel: the one thing that needs the reader, or the details of one row opened in place. */
  | { t: "card"; tone: Tone; icon?: string; title: string; text?: string; status?: Badge; button?: Button; buttons?: Button[]; link?: Button; body?: Block[] }
  /** `lead` and `leadButtons` sit at the left, after the pickers; `status` and `buttons` at the right. */
  | { t: "toolbar"; label: string; pickers?: Picker[]; lead?: Badge; leadButtons?: Button[]; status?: Badge; buttons?: Button[] }
  /** A state said in one line (icon and words); with `text`, a two-line summary: the words in bold and a line under them. */
  | { t: "status"; status: Badge; aside?: string; text?: string; /** Rarer actions of what the line describes, folded at its end. */ menu?: Button[] }
  /** Which workspace this is: drawn only in a narrow view, where the header has no room for it. */
  | { t: "progress"; value: number; text: string; aside?: string; label: string }
  /** `wide`: a long paragraph that still uses the whole content width. */
  | { t: "text"; text: string; tone?: Tone; small?: boolean; wide?: boolean }
  | { t: "banner"; tone: Tone; icon: string; title: string; text?: string; actions?: Button[] }
  | { t: "cards"; label: string; items: Card[] }
  | { t: "metrics"; label: string; items: { label: string; value: string; icon?: string; tone?: Tone }[] }
  | { t: "list"; label: string; items: Item[]; layout?: "rows" | "tiles"; /** Full-width, responsive action buttons inside attention/workspace cards. */ actionLayout?: "card"; empty?: { title: string; text: string; actions?: Button[] } }
  /**
   * A list (`primary`, whose chosen row is `selected`) and that row's `detail`: side by side when the region is wide, else
   * expanded right under the row. `detailKey` is the explicit selection (absent: the narrow layout starts collapsed),
   * `reveal` counts deep links, `head` (tabs) sits above the split, or atop the expanded details.
   */
  | { t: "split"; label: string; primary: Block[]; detail: Block[]; detailKey?: string; reveal?: number; head?: Block[] }
  | { t: "settingsGroups"; query: string; /** The search box: drawn in the same card as the category list. */ head: Block[]; groups: { id: string; title: string; forms: ResolvedForm[]; /** Shown under the group's forms while it is the open category. */ blocks?: Block[] }[] }
  | { t: "facts"; items: { k: string; v: string }[] }
  | { t: "buttons"; label: string; items: Button[]; layout?: "equal" | "related" | "fluid"; /** Maintenance actions, folded at the end. */ menu?: Button[] }
  | { t: "disclosure"; summary: string; blocks: Block[]; open?: boolean; /** An action on the same line as the summary. */ aside?: Button; /** With any of these the summary is drawn as a list row (tile, second line, state at the right). */ icon?: string; text?: string; status?: Badge }
  | { t: "filters"; label: string; /** Drawn as section tabs (a line under the active one) instead of filter chips: the choices are pages, not a filter. */ tabs?: true; items: { label: string; count?: number; action: ActionId; target: string; active: boolean }[]; /** Commands of the open tab, at the other end of the tab line. */ actions?: Button[]; /** Rarer commands of the open tab, folded under one button. */ menu?: Button[] }
  | { t: "steps"; label: string; items: string[]; bullets?: boolean }
  /** Preformatted plain text (a result, a reply): drawn as text, never as markup; the host has already neutralised control characters. */
  | { t: "pre"; label: string; text: string; /** `span:kind`: `text` is not the whole stored content, so Copy asks the host for it. */ copy?: string; /** Long text starts collapsed. */ collapsible?: boolean }
  /** Recorded code of a Code Mode run. `preview` is `text` with long literals folded (display only); `copy` as for `pre`. */
  | { t: "source"; label: string; title: string; language: "javascript" | "typescript" | "python"; text: string; preview?: string; folded: number; copy?: string }
  | { t: "terms"; items: { term: string; text: string }[] }
  | { t: "table"; label: string; head: string[]; rows: (string | Cell)[][] }
  | { t: "grid"; label: string; head: string[]; rows: GridRow[]; /** Index of the column to emphasise (the current one). */ highlightCol?: number; /** Disable pagination for concise reference inventories; all rows are displayed. */ pagination?: boolean; empty?: { title: string; text: string }; /** Density hint for shorter grids; both compact and regular grids keep readable column minimums and horizontal scroll. */ compact?: boolean; /** Prefer roomier one-line columns for log-like data (all table cells remain on one line). */ nowrap?: boolean; /** The rows are only the newest part of a longer list the host keeps: `total` rows exist, and `more` is sent when the person pages past what is loaded. Filtering and sorting belong to the host then (the grid offers neither). */ remote?: { total: number; more: Button }; /** Rows whose cell in column `col` is one of `values` start hidden by that column's filter; the person can show them again. */ hideByDefault?: { col: number; values: string[] } }
  | { t: "authPolicy"; policy: AuthPolicyModel }
  | { t: "search"; label: string; value: string }
  /** The create or edit form of a managed bearer token; never carries a secret. */
  | { t: "tokenEditor"; editor: TokenEditorModel }
  /** The editor of the models each kind of work tries; its Save and Sync answer with `routing.*` messages. */
  | { t: "routing"; view: RoutingView }
  /** An editable form the host described (values, constraints, where each value comes from); never carries a secret value. */
  /** `bare`: no heading or description over it (the page already says them); the title stays its accessible name. */
  | { t: "form"; form: ResolvedForm; bare?: boolean }
  /** The draft of a new model profile: provider, name, key. Nothing is written until it is sent. */
  | { t: "endpointCreate"; providers: { id: string; label: string; family: Family; baseUrl: string; builtIn: boolean }[]; selected?: string; cancel: Button; custom: Button; manage: Button }
  /** A saved provider (address and protocol, never a key); `id` is empty for a new one. */
  | { t: "providerForm"; id: string; label: string; family: string; baseUrl: string; families: { value: string; label: string }[]; remove?: Button; createProfile?: Button }
  /** A live pairing code: its QR beside the code and link (each with its own Copy), the time left and the two ways on. */
  | { t: "pairing"; qr?: string; qrLabel: string; codeLabel: string; code: string; linkLabel: string; link: string; countdownLabel: string; expiresAtMs: number; open: Button; cancel: Button }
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
  | { t: "tabs"; label: string; items: { label: string; route: Route; active: boolean; count?: number }[]; actions?: Button[]; menu?: Button[] };

export interface NavItem { route: Route; label: string; icon: string; active: boolean; badge?: number; badgeLabel?: string }
export type NavGroupId = "overview" | "work" | "access" | "integrations" | "system";
export interface NavGroup { id: NavGroupId; label: string; icon: string; description: string; items: NavItem[] }

/** A place "Find a page" can open: a route, and for a section inside it the action that selects the section. */
/** `trail` is the breadcrumb above the entry: its menu, then the page it is a section of. */
export interface FindEntry { id: string; group: NavGroupId; trail: string[]; title: string; text: string; route: Route; action?: ActionId; target?: string }

/** One line of the activity panel; `route` is the page that explains or changes it. */
export interface ActivityRow {
  id: "gateway" | "workspace" | "mode" | "local" | "openai" | "named" | "quick" | "auth" | "running" | "decisions";
  label: string; value: string; detail?: string; tone: Tone; icon: string; route: Route;
  /** Picks the tab of `route` this line is about; sent after the navigation. */
  action?: ActionId; target?: string;
  /** Set on the first row of a group: its heading and the link that manages the group. */
  section?: { label: string; link: Button };
}
/** The header's status chip and the panel it opens. */
export interface Activity {
  trigger: { status: string; tone: Tone; icon: string };
  /** Set while the permission mode is elevated: the warning stays on the closed chip. */
  elevated?: string;
  /** Fixed order; one row per connection channel, so a failing one never hides the others. */
  rows: ActivityRow[];
  /** Activate or reconcile, when this window does not hold a healthy workspace. */
  activate?: Button;
  links: Button[];
}

export interface PageHead {
  /** Actions at the right of the page title. */
  buttons?: Button[];
  /** Rarer actions, folded under one button after `buttons`. */
  menu?: { label: string; items: Button[] };
  /** Rarer actions folded under an unlabelled "more" button, the last thing in the title line. */
  more?: Button[];
  status?: Badge;
  note?: string;
}
export interface Page { route: Route; title: string; blocks: Block[]; head?: PageHead }

export interface Shell {
  headline: string;
  tone: Tone;
  /** The workspace this window shows; its name opens the window picker. */
  workspace: { name: string; status: string; tone: Tone; icon: string };
  activity: Activity;
  /** Overview and the four menus; exactly one item is current. */
  nav: NavGroup[];
  /** Everything "Find a page" searches. */
  find: FindEntry[];
  /** The shell of a details tab: only the page, no header, no navigation. */
  detail?: true;
}

export type HostMessage =
  | { type: "state"; seq: number; shell: Shell; page: Page }
  | { type: "notice"; level: "info" | "error"; text: string }
  | FormResult
  | FormPicked
  | DialogHostMessage
  | RoutingResult;

export type WebviewMessage =
  | { type: "ready" }
  | { type: "navigate"; route: Route }
  | { type: "action"; action: ActionId; target?: string }
  | { type: "filter"; value: string }
  | FormSubmit
  | FormCancel
  | FormPick
  | TokenSave
  | AuthSave
  | DialogAnswer
  | RoutingMessage
  | EndpointMessage;