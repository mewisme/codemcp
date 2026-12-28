// The decision rules of the isolated decision pages, free of React and the DOM so they can be tested. The page holds no data of
// its own: it renders the model the host sent and posts exactly these shapes, which the host validates again (it decides, not the
// page):
//   - approval: `{type:"decide", choice}` (allowOnce | allowSession | deny) and, for a preview button, `{type:"openPreview",
//     previewId}` (32 hex digits; opens a read-only document and decides nothing);
//   - OAuth consent: `{type:"decide", choice, scopes}` (approve | deny);
//   - OAuth rebind and Telegram pairing review: `{type:"decide", choice}` (approve | deny).
//   - work-plan review: `{type:"decide", choice}` (approve | reject | close; reject may carry `comment`). Closing decides nothing.
// One decision only: after it is posted every control is disabled and nothing else is posted. A countdown that reaches zero
// disables Allow and Approve (Deny stays). Escape denies, except on the Telegram review, where closing decides nothing.
// Consent offers every scope the server offers, whether or not the client asked for it (the requested ones are preselected,
// `control` never is) and needs at least one ticked. Ticking `control` temporarily selects every offered scope and locks the
// others; unticking it restores exactly the last manual selection, limited to what is still offered.
import type { DecisionPage, DecisionView } from "./decision-model.js";

export type Choice = "allowOnce" | "allowSession" | "deny" | "approve" | "approveEnd" | "reject" | "close";
export type Outgoing = { type: "decide"; choice: Choice; scopes?: string[]; comment?: string } | { type: "openPreview"; previewId: string };

const CHOICES: Record<DecisionPage, readonly Choice[]> = {
  approval: ["allowOnce", "allowSession", "deny"],
  "oauth-consent": ["approve", "deny"],
  "oauth-rebind": ["approve", "deny"],
  "telegram-review": ["approve", "deny"],
  "work-plan": ["approve", "approveEnd", "reject", "close"],
};

const PREVIEW_ID = /^[0-9a-f]{32}$/;
const CONTROL = "control";

export interface DecisionState {
  /** The one decision was posted. */
  sent: boolean;
  /** The countdown reached zero: Allow and Approve are gone. */
  expired: boolean;
  /** Ticked permissions (consent only). */
  picked: readonly string[];
  /** What the person ticked by hand, without `control`: restored when `control` is unticked. */
  manual: readonly string[];
  /** What the person typed for the agent (work-plan review only); sent with Reject. */
  comment: string;
}

/** The longest comment a rejection may carry; the host refuses more. */
export const MAX_REJECT_COMMENT = 4000;

/** The permissions of the consent section, in the order the page shows them. */
export function offeredScopes(view: DecisionView): string[] {
  return view.sections.flatMap((s) => (s.kind === "pick" ? s.rows.filter((r) => r.offered).map((r) => r.scope) : []));
}

/** Control grants everything: when it is ticked every offered scope is ticked. */
function settle(offered: readonly string[], picked: readonly string[]): string[] {
  const ok = picked.filter((p) => offered.includes(p));
  return ok.includes(CONTROL) ? [...offered] : ok;
}

export function initialState(view: DecisionView): DecisionState {
  const offered = offeredScopes(view);
  const preset = view.sections.flatMap((s) => (s.kind === "pick" ? s.rows.filter((r) => r.offered && r.checked).map((r) => r.scope) : []));
  return { sent: false, expired: false, picked: settle(offered, preset), manual: offered.filter((o) => o !== CONTROL && preset.includes(o)), comment: "" };
}

/** A box is locked while Control is ticked (Control itself stays free so it can be unticked). */
export const isLocked = (st: DecisionState, scope: string): boolean => scope !== CONTROL && st.picked.includes(CONTROL);

/** Escape is a deny, except on the Telegram review and the work-plan review, where closing the page decides nothing. */
export const escapeChoice = (page: DecisionPage): Choice | undefined => (page === "telegram-review" ? undefined : page === "work-plan" ? "close" : "deny");

/** Whole seconds left, never below zero. */
export const secondsLeft = (untilMs: number, nowMs: number): number => Math.max(0, Math.ceil((untilMs - nowMs) / 1000));

export class DecisionController {
  private state: DecisionState;
  private readonly listeners = new Set<() => void>();
  private readonly offered: string[];

  constructor(readonly view: DecisionView, private readonly post: (m: Outgoing) => void) {
    this.offered = offeredScopes(view);
    this.state = initialState(view);
  }

  readonly snapshot = (): DecisionState => this.state;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  private set(next: DecisionState): void {
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  /** Whether the choice may be posted right now. */
  can(choice: Choice): boolean {
    const st = this.state;
    if (st.sent || !CHOICES[this.view.page].includes(choice)) return false;
    if (choice === "deny" || choice === "reject" || choice === "close") return true;
    if (st.expired) return false;
    const a = this.view.actions;
    if (choice === "allowSession") return a.session !== undefined;
    if (choice === "approveEnd") return a.approveEnd !== undefined;
    if (a.positive === undefined) return false;
    return choice !== "approve" || this.view.page !== "oauth-consent" || st.picked.length > 0;
  }

  /** Ticks or unticks a permission. Ignored once decided, for a locked box and for a scope that is not offered. */
  setScope(scope: string, on: boolean): void {
    const st = this.state;
    if (st.sent || !this.offered.includes(scope) || isLocked(st, scope)) return;
    if (scope === CONTROL) {
      this.set({ ...st, picked: on ? [...this.offered] : this.offered.filter((o) => st.manual.includes(o)) });
      return;
    }
    const manual = this.offered.filter((o) => (o === scope ? on : st.manual.includes(o)));
    this.set({ ...st, manual, picked: manual });
  }

  /** The text typed for the agent. Ignored once decided and past the longest comment. */
  setComment(text: string): void {
    if (this.state.sent || text.length > MAX_REJECT_COMMENT || text === this.state.comment) return;
    this.set({ ...this.state, comment: text });
  }

  /** The countdown reached zero. */
  expire(): void {
    if (!this.state.expired) this.set({ ...this.state, expired: true });
  }

  /** Posts the one decision. Returns false (and posts nothing) when it is not allowed or one was already posted. */
  decide(choice: Choice): boolean {
    if (!this.can(choice)) return false;
    const st = this.state;
    this.set({ ...st, sent: true }); // before the post: a second click in the same tick finds the page already decided
    if (this.view.page === "oauth-consent") this.post({ type: "decide", choice, scopes: choice === "approve" ? this.offered.filter((o) => st.picked.includes(o)) : [] });
    else if (choice === "reject" && st.comment.trim() !== "") this.post({ type: "decide", choice, comment: st.comment.trim() });
    else this.post({ type: "decide", choice });
    return true;
  }

  /** Asks the host to open a read-only preview. Decides nothing, so it does not end the page. */
  openPreview(previewId: string): boolean {
    if (this.state.sent || this.view.page !== "approval" || !PREVIEW_ID.test(previewId)) return false;
    this.post({ type: "openPreview", previewId });
    return true;
  }

  /** The Escape key. */
  escape(): boolean {
    const c = escapeChoice(this.view.page);
    return c !== undefined && this.decide(c);
  }
}
