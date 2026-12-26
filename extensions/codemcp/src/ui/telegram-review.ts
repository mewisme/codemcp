// How a Telegram pairing request is put in front of the owner, free of `vscode` so the rules are testable. Modeled on the OAuth
// consent page but with one deliberate difference: closing, timing out, losing the gateway or failing to open the page is NOT a
// decision. The request simply stays pending (until it expires, or until the owner reviews it from the Control Center); only
// the Deny and Approve buttons ever reach the gateway, and only once.
//   - Only the window the gateway named (`reviewWindow` of `telegram.changed`) opens pages by itself; any window may review a
//     pending request on demand from the Control Center. Both mint the one-shot decision token with `telegram.pairing.review`.
//   - The token lives in this module's closure only: not in the page model, the HTML, a message, a log line or a notification.
//   - The page can post exactly `{type:"decide", choice:"approve"|"deny"}`; it counts only when it comes from the page opened
//     for THIS request, once, while the request is live. A forged shape, another panel, a repeat or a late click does nothing.
//   - One page is open at a time; further requests wait their turn. A request that was already shown, or is being decided, or
//     was decided, is never opened again by itself.
//   - Every field of a Telegram person is untrusted text: flattened, control characters shown as escapes, bounded, escaped as
//     HTML. The device is never guessed: the Bot API does not provide one.
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { countdownView, decisionLabels, remaining, type PageContext } from "./approval-detail.js";
import { decisionHtml } from "./decision-page.js";
import type { DecisionView, FactView } from "./decision-model.js";
import { telegramError, shownText, type DecisionResult, type PairingRequest, type ReviewGrant, type TelegramChanged } from "./telegram.js";
import { t } from "../i18n.js";

export interface ReviewModel {
  title: string;
  /** Display name, then `@username` when there is one. */
  name: string;
  username: string | undefined;
  userId: string;
  chatId: string;
  chatType: string;
  language: string | undefined;
  device: string;
  requestedAtMs: number;
  expiresAtMs: number;
  remainingText: string;
}

const clock = (ms: number): string => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");

export function reviewModel(req: PairingRequest, now: number): ReviewModel {
  const i = req.identity;
  const name = shownText([i.firstName, i.lastName ?? ""].join(" "), 120);
  return {
    title: t("ui.telegram_review.a_telegram_account_asks_to_be"),
    name: name === "" ? t("ui.telegram_review.no_name") : name,
    username: i.username !== undefined ? shownText(i.username, 40) : undefined,
    userId: shownText(i.userId, 24),
    chatId: shownText(i.chatId, 24),
    chatType: t("ui.telegram_review.private"),
    language: i.languageCode !== undefined ? shownText(i.languageCode, 16) : undefined,
    device: t("ui.telegram_review.not_available_from_telegram"),
    requestedAtMs: req.createdAtMs,
    expiresAtMs: req.expiresAtMs,
    remainingText: remaining(req.expiresAtMs - now),
  };
}

/** What the pairing review page shows, as the model the page renders. */
export function reviewView(m: ReviewModel): DecisionView {
  const facts: FactView[] = [
    { label: t("presentation.pages.name"), value: m.name, strong: true },
    { label: t("ui.telegram_review.username"), value: m.username !== undefined ? `@${m.username}` : t("ui.oauth_consent.none") },
    { label: t("ui.telegram_review.telegram_user_id"), value: m.userId, strong: true },
    { label: t("ui.telegram_review.chat_type"), value: m.chatType },
    { label: t("ui.telegram_review.chat_id"), value: m.chatId },
    ...(m.language !== undefined ? [{ label: t("forms.registry.language"), value: m.language }] : []),
    { label: t("ui.telegram_review.device"), value: m.device },
    { label: t("ui.telegram_review.requested"), value: clock(m.requestedAtMs) },
    { label: t("presentation.oauth_page.expires"), value: clock(m.expiresAtMs) },
  ];
  return {
    page: "telegram-review",
    title: m.title,
    note: t("ui.telegram_review.nothing_granted_yet"),
    lead: t("ui.telegram_review.someone_sent_your_bot_a_pairing"),
    sections: [
      { kind: "alert", role: "note", text: t("ui.telegram_review.check_the_telegram_user_id_against") },
      { kind: "facts", facts },
    ],
    actions: { positive: { label: t("common.approve") }, deny: { label: t("common.deny") } },
    countdown: countdownView(t("ui.telegram_review.expires_in_after_that_this_request", { value: "{0}" }), m.remainingText, m.expiresAtMs),
    footer: t("ui.telegram_review.closing_this_tab_or_letting_the"),
    labels: decisionLabels(),
  };
}

/** The review page: the shell plus the model the React page renders. Holds no token. */
export const reviewHtml = (ctx: PageContext, m: ReviewModel): string => decisionHtml(ctx, reviewView(m));

export type ReviewVerdict = { approve: boolean } | { refused: "expired" | "stale" };

/** The host's one-shot validation of what the page posts. */
export class ReviewGate {
  private bound: object | undefined;
  private done = false;

  constructor(private readonly live: () => "ok" | "expired" | "stale") {}

  bind(panel: object): void { this.bound = panel; }

  /** After this nothing is accepted (the page closed, the request settled or expired). */
  close(): void { this.done = true; }

  accept(from: object, raw: unknown): ReviewVerdict | undefined {
    if (this.done || this.bound === undefined || from !== this.bound) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const keys = Object.keys(raw).sort();
    if (keys.length !== 2 || keys[0] !== "choice" || keys[1] !== "type") return undefined;
    const type: unknown = Reflect.get(raw, "type");
    const choice: unknown = Reflect.get(raw, "choice");
    if (type !== "decide" || (choice !== "approve" && choice !== "deny")) return undefined;
    const live = this.live();
    this.done = true;
    return live === "ok" ? { approve: choice === "approve" } : { refused: live };
  }
}

export interface ReviewSession {
  /** Identity of the page; messages are accepted only from this object. */
  panel: object;
  /** Settles when the page is gone (closed by the user or by us). */
  closed: Promise<void>;
  reveal(): void;
}

export interface ReviewUi {
  /** Opens the themed page; throws when it cannot be opened or rendered (nothing is decided then). */
  openDetail(model: ReviewModel, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): ReviewSession;
  /** A non-modal message that says what happened. */
  say(level: "info" | "warn", text: string): void;
}

export interface ReviewClient {
  pairingPending(): Promise<PairingRequest[]>;
  pairingReview(requestId: string): Promise<ReviewGrant>;
  pairingDecide(requestId: string, decisionToken: string, approve: boolean): Promise<DecisionResult>;
}

export interface ReviewDeps {
  /** This window's instance id; the gateway names it as `reviewWindow` when it should open pages by itself. */
  windowId: string;
  client: ReviewClient;
  ui: ReviewUi;
  now(): number;
  log(line: string): void;
  /** Something was decided or went stale: refetch the facts. */
  settled(): void;
}

interface Open { requestId: string; session: ReviewSession; ac: AbortController; gate: ReviewGate; timer: ReturnType<typeof setTimeout> }

/** All the pages this window shows for pairing requests; one at a time. */
export class TelegramReview {
  private readonly queue: { req: PairingRequest; manual: boolean }[] = [];
  /** Requests whose page was shown, is being decided, or was decided: never opened again by themselves. */
  private readonly handled = new Set<string>();
  private open: Open | undefined;
  private starting = false;
  private scanning = false;
  private disposed = false;

  constructor(private readonly d: ReviewDeps) {}

  /** The request id of the page on screen, if any. */
  current(): string | undefined { return this.open?.requestId; }

  /** The gateway says the pairing facts changed: only the window it names opens pages by itself. */
  async onChanged(ev: TelegramChanged): Promise<void> {
    if (this.disposed || ev.reviewWindow !== this.d.windowId || ev.pending === 0) return;
    await this.scan(false);
  }

  /** The owner pressed Review on a request in the Control Center (any window may). */
  async reviewRequest(requestId: string): Promise<boolean> {
    if (this.disposed) return false;
    if (this.open?.requestId === requestId) { this.open.session.reveal(); return true; }
    const found = (await this.d.client.pairingPending()).find((r) => r.requestId === requestId && r.state === "pending");
    if (!found) { this.d.ui.say("warn", t("ui.telegram_flow.that_pairing_request_is_no_longer")); this.d.settled(); return false; }
    this.enqueue(found, true);
    this.pump();
    return true;
  }

  private async scan(manual: boolean): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      for (const r of await this.d.client.pairingPending()) if (r.state === "pending") this.enqueue(r, manual);
    } catch (e) {
      this.d.log(`telegram review: could not list pending requests (${telegramError(e)})`);
    } finally { this.scanning = false; }
    this.pump();
  }

  private enqueue(req: PairingRequest, manual: boolean): void {
    if (this.open?.requestId === req.requestId || this.queue.some((q) => q.req.requestId === req.requestId)) return;
    if (!manual && this.handled.has(req.requestId)) return;
    if (this.d.now() >= req.expiresAtMs) return;
    this.queue.push({ req, manual });
  }

  /** Leaves every request pending: pages close, nothing is sent (the gateway went away, or the extension deactivates). */
  cancelAll(why: string): void {
    this.queue.length = 0;
    const o = this.open;
    if (o) { this.d.log(`telegram review: ${why}; the request stays pending`); this.finish(o); }
  }

  dispose(): void { this.disposed = true; this.cancelAll("disposed"); }

  private pump(): void {
    if (this.disposed || this.open || this.starting) return;
    const next = this.queue.shift();
    if (next) void this.start(next.req);
  }

  private async start(req: PairingRequest): Promise<void> {
    this.starting = true;
    let grant: ReviewGrant;
    try {
      grant = await this.d.client.pairingReview(req.requestId);
    } catch (e) {
      this.starting = false;
      this.d.log(`telegram review: could not start the review (${telegramError(e)})`);
      this.d.ui.say("warn", t("ui.telegram_review.the_pairing_request_could_not_be", { review: telegramError(e) }));
      this.d.settled();
      this.pump();
      return;
    }
    this.starting = false;
    if (this.disposed) return;
    if (grant.request.requestId !== req.requestId || grant.request.state !== "pending" || this.d.now() >= grant.request.expiresAtMs) { this.d.settled(); this.pump(); return; }
    this.handled.add(req.requestId);
    const token = grant.decisionToken; // stays in this closure
    const request = grant.request;
    const ac = new AbortController();
    const live = (): "ok" | "expired" | "stale" => (ac.signal.aborted ? "stale" : this.d.now() >= request.expiresAtMs ? "expired" : "ok");
    const gate = new ReviewGate(live);
    let session: ReviewSession;
    try {
      session = this.d.ui.openDetail(reviewModel(request, this.d.now()), (from, raw) => { void this.onMessage(request, token, gate, from, raw); }, ac.signal);
    } catch (e) {
      this.d.log(`telegram review: page failed to open (${sanitizeDiagnostic(e instanceof Error ? e.message : "error")})`);
      this.d.ui.say("warn", t("ui.telegram_review.the_pairing_review_page_could_not"));
      this.pump();
      return;
    }
    gate.bind(session.panel);
    const timer = setTimeout(() => {
      if (this.open?.session === session) { this.d.ui.say("warn", t("ui.telegram_review.a_pairing_request_expired_before_it")); this.finish(this.open); this.d.settled(); }
    }, Math.max(0, request.expiresAtMs - this.d.now()));
    const open: Open = { requestId: request.requestId, session, ac, gate, timer };
    this.open = open;
    void session.closed.then(() => { if (this.open === open) this.finish(open); });
  }

  private finish(o: Open): void {
    clearTimeout(o.timer);
    o.gate.close();
    o.ac.abort();
    if (this.open === o) this.open = undefined;
    this.pump();
  }

  private async onMessage(req: PairingRequest, token: string, gate: ReviewGate, from: object, raw: unknown): Promise<void> {
    const v = gate.accept(from, raw);
    if (!v) return;
    const o = this.open;
    if ("refused" in v) {
      this.d.ui.say("warn", v.refused === "expired" ? t("ui.telegram_review.that_pairing_request_expired_nothing_was") : t("ui.telegram_review.that_pairing_request_is_no_longer"));
      if (o?.requestId === req.requestId) this.finish(o);
      this.d.settled();
      return;
    }
    try {
      const r = await this.d.client.pairingDecide(req.requestId, token, v.approve);
      this.d.log(`telegram review: request ${req.requestId.slice(0, 8)} ${v.approve ? "approved" : "denied"}`);
      this.d.ui.say("info", v.approve ? (r.account ? t("ui.telegram_review.paired_paired", { paired: shownText(r.account.firstName, 60) }) : t("ui.telegram_review.approved")) : t("ui.telegram_review.denied_for_this_pairing_code_the"));
    } catch (e) {
      this.d.log(`telegram review: decision failed (${telegramError(e, token)})`);
      this.d.ui.say("warn", t("ui.telegram_review.the_decision_was_not_applied", { applied: telegramError(e, token) }));
    }
    if (o?.requestId === req.requestId) this.finish(o);
    this.d.settled();
  }
}
