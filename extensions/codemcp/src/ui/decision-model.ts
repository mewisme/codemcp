// The data the isolated decision pages (approval, OAuth consent, OAuth rebind, Telegram pairing review) render. The extension host
// builds it from facts it fetched and embeds it in the page as inert JSON; the page renders exactly this and holds no data of its
// own. Types only, so the host and the React page share one contract.

/** Which decision page this is. It fixes which answers the page may post (see `src/webview/approval/decision.ts`). */
export type DecisionPage = "approval" | "oauth-consent" | "oauth-rebind" | "telegram-review";

export interface FactView { label: string; value: string; /** Shown in bold. */ strong?: boolean }

/** One permission of a consent page: a checkbox. */
export interface ScopeView { scope: string; word: string; help: string; high: boolean; requested: boolean; checked: boolean; /** Offered as a checkbox (everything the server offers); otherwise shown disabled and never granted. */ offered: boolean }

export type SectionView =
  | { kind: "alert"; /** `alert` interrupts, `note` does not. */ role: "alert" | "note"; text: string }
  | { kind: "facts"; facts: FactView[] }
  | { kind: "managed"; heading: string; warning: string; facts: FactView[] }
  /** Text the user must read in full: an exact command, arguments, or a diff (`+`/`-` lines are marked). */
  | { kind: "code"; heading: string; text: string; diff: boolean; alert?: string }
  | { kind: "previews"; heading: string; links: { previewId: string; label: string }[]; notes: string[] }
  | { kind: "pick"; legend: string; hint: string; rows: ScopeView[] }
  | { kind: "list"; legend: string; rows: { word: string; help: string; high: boolean }[] };

export interface DecisionActions {
  /** Allow once (approval) or Approve (every other page); absent when the request can only be denied. */
  positive?: { label: string };
  /** Allow for this session, with the scope it would cover. */
  session?: { label: string; scope: string };
  deny: { label: string };
}

export interface DecisionView {
  page: DecisionPage;
  title: string;
  lead?: string;
  sections: SectionView[];
  actions: DecisionActions;
  /** "Expires in {0}. …" split around the countdown. */
  countdown: { before: string; after: string; initial: string; expiresAtUnixMs: number };
  /** What closing the page, Escape and expiry do. */
  footer: string;
  labels: { highRisk: string; askedFor: string };
}
