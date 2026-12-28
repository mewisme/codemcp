// The data the isolated decision pages (approval, OAuth consent, OAuth rebind, Telegram pairing review) render. The extension host
// builds it from facts it fetched and embeds it in the page as inert JSON; the page renders exactly this and holds no data of its
// own. Types only, so the host and the React page share one contract.

/** Which decision page this is. It fixes which answers the page may post (see `src/webview/approval/decision.ts`). */
export type DecisionPage = "approval" | "oauth-consent" | "oauth-rebind" | "telegram-review" | "work-plan";

export interface FactView { label: string; value: string; /** Shown in bold. */ strong?: boolean }

/** One permission of a consent page: a checkbox. */
export interface ScopeView { scope: string; word: string; help: string; high: boolean; requested: boolean; checked: boolean; /** Offered as a checkbox (everything the server offers); otherwise shown disabled and never granted. */ offered: boolean }

export type SectionView =
  | { kind: "alert"; /** `alert` interrupts, `note` does not. */ role: "alert" | "note"; text: string; /** A second, quieter paragraph. */ detail?: string }
  /** A code to compare with the one another screen shows; drawn once, large. */
  | { kind: "compare"; heading: string; text: string; code: string }
  /** Facts most people never need, behind a closed disclosure. */
  | { kind: "details"; summary: string; facts: FactView[]; /** Text shown as it came, one line or block each. */ lines?: string[] }
  | { kind: "facts"; facts: FactView[] }
  /** One paragraph; line breaks are kept. */
  | { kind: "text"; text: string }
  | { kind: "subagent"; heading: string; warning: string; facts: FactView[] }
  /** Text the user must read in full: an exact command, arguments, or a diff (`+`/`-` lines are marked). */
  /** `label` names the block (heading then names the subject inside its card); `open` are previews linked beside the heading. */
  | { kind: "code"; heading: string; text: string; diff: boolean; /** Words that name the code's language, for highlighting only. */ language?: string; alert?: string; label?: string; open?: { previewId: string; label: string; title: string }[] }
  /** Markdown the page draws as a safe preview (headings, lists, code, emphasis; never markup, never links that open). */
  | { kind: "markdown"; heading: string; text: string }
  | { kind: "previews"; heading: string; links: { previewId: string; label: string }[]; notes: string[] }
  | { kind: "pick"; legend: string; hint: string; rows: ScopeView[] }
  | { kind: "list"; legend: string; rows: { word: string; help: string; high: boolean }[] };

export interface DecisionActions {
  /** Allow once (approval) or Approve (every other page); absent when the request can only be denied. */
  positive?: { label: string };
  /** Allow for this session, with the scope it would cover. */
  session?: { label: string; scope: string };
  deny: { label: string };
  /** Approve, then end the Plan Mode of the session that submitted the plan (the work-plan review, only when that session is still planning). */
  approveEnd?: { label: string };
  /** A way out that decides nothing (the work-plan review: closing the page is not a decision). */
  close?: { label: string };
  /** A free-text box whose content travels with the deny choice (the work-plan review: why the plan was sent back). */
  comment?: { label: string; placeholder: string };
}

export interface DecisionView {
  /** The tool that asks, named beside the product in the header. */
  tool?: string;
  /** A short fact about the subject, beside the title. */
  meta?: string;
  page: DecisionPage;
  title: string;
  /** Shown at the right of the page header. */
  workspace?: string;
  /** One sentence on what deciding does and does not do, shown under "Decision scope" before {@link footer}. */
  scope?: string;
  /** What has happened so far ("No changes applied"), beside the decision buttons. */
  note?: string;
  lead?: string;
  sections: SectionView[];
  actions: DecisionActions;
  /** "Expires in {0}. …" split around the countdown; absent on a page that never expires by itself (the work-plan review). */
  countdown?: { before: string; after: string; initial: string; expiresAtUnixMs: number };
  /** What closing the page, Escape and expiry do. */
  footer: string;
  labels: { highRisk: string; askedFor: string };
}
