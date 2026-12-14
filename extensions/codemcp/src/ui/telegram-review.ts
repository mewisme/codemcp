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
import { escapeHtml, remaining, visible, type PageContext } from "./approval-detail.js";
import { telegramError, shownText, type DecisionResult, type PairingRequest, type ReviewGrant, type TelegramChanged } from "./telegram.js";
import { bundleJson, tr } from "../i18n.js";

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
    title: tr("A Telegram account asks to be paired"),
    name: name === "" ? tr("(no name)") : name,
    username: i.username !== undefined ? shownText(i.username, 40) : undefined,
    userId: shownText(i.userId, 24),
    chatId: shownText(i.chatId, 24),
    chatType: tr("Private"),
    language: i.languageCode !== undefined ? shownText(i.languageCode, 16) : undefined,
    device: tr("Not available from Telegram"),
    requestedAtMs: req.createdAtMs,
    expiresAtMs: req.expiresAtMs,
    remainingText: remaining(req.expiresAtMs - now),
  };
}

/** The review page. Everything is escaped text; the CSP allows only our nonce script and local styles. Holds no token. */
export function reviewHtml(ctx: PageContext, m: ReviewModel): string {
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  const e = (s: string): string => escapeHtml(visible(s));
  const facts: [string, string, boolean][] = [
    [tr("Name"), m.name, true],
    [tr("Username"), m.username !== undefined ? `@${m.username}` : tr("(none)"), false],
    [tr("Telegram user ID"), m.userId, true],
    [tr("Chat type"), m.chatType, false],
    [tr("Chat ID"), m.chatId, false],
    ...(m.language !== undefined ? [[tr("Language"), m.language, false] as [string, string, boolean]] : []),
    [tr("Device"), m.device, false],
    [tr("Requested"), clock(m.requestedAtMs), false],
    [tr("Expires"), clock(m.expiresAtMs), false],
  ];
  const dl = facts.map(([k, v, strong]) => `<dt>${e(k)}</dt><dd>${strong ? `<strong>${e(v)}</strong>` : e(v)}</dd>`).join("");
  const [before, after = ""] = tr("Expires in {0}. After that this request can no longer be approved.", "{0}").split("{0}");
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(m.title)}</title><link rel="stylesheet" href="${ctx.css}"></head>
<body data-page="telegram-review"><main><h1>${e(m.title)}</h1><p class="lead">${e(tr("Someone sent your bot a pairing code. Approving lets this Telegram account use the features you enable for it in a private chat with your bot. It does not sign anyone in anywhere else."))}</p>
<p class="warn" role="note">${e(tr("Check the Telegram user ID against the person you expect. A display name or @username can be copied by anyone."))}</p><dl>${dl}</dl>
<p class="hint">${e(before ?? "")}<span id="countdown" data-expires="${Math.trunc(m.expiresAtMs)}">${e(m.remainingText)}</span>${e(after)}</p>
<div class="actions"><button type="button" data-choice="approve" id="approve">${e(tr("Approve"))}</button><button type="button" class="secondary" data-choice="deny" autofocus>${e(tr("Deny"))}</button></div>
<p class="hint">${e(tr("Closing this tab or letting the request expire decides nothing: the request stays pending until it expires, and you can review it again from the Control Center."))}</p></main>
<script nonce="${ctx.nonce}" type="application/json" id="l10n">${bundleJson()}</script>
<script nonce="${ctx.nonce}" src="${ctx.js}"></script></body></html>`;
}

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
    if (!found) { this.d.ui.say("warn", tr("That pairing request is no longer waiting.")); this.d.settled(); return false; }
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
      this.d.ui.say("warn", tr("The pairing request could not be opened for review: {0}", telegramError(e)));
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
      this.d.ui.say("warn", tr("The pairing review page could not be opened. The request stays pending; review it from the Control Center."));
      this.pump();
      return;
    }
    gate.bind(session.panel);
    const timer = setTimeout(() => {
      if (this.open?.session === session) { this.d.ui.say("warn", tr("A pairing request expired before it was decided. Nothing was approved.")); this.finish(this.open); this.d.settled(); }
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
      this.d.ui.say("warn", v.refused === "expired" ? tr("That pairing request expired. Nothing was approved.") : tr("That pairing request is no longer current. Nothing was approved."));
      if (o?.requestId === req.requestId) this.finish(o);
      this.d.settled();
      return;
    }
    try {
      const r = await this.d.client.pairingDecide(req.requestId, token, v.approve);
      this.d.log(`telegram review: request ${req.requestId.slice(0, 8)} ${v.approve ? "approved" : "denied"}`);
      this.d.ui.say("info", v.approve ? (r.account ? tr("Paired {0}.", shownText(r.account.firstName, 60)) : tr("Approved.")) : tr("Denied for this pairing code. The person can ask again with a new code."));
    } catch (e) {
      this.d.log(`telegram review: decision failed (${telegramError(e, token)})`);
      this.d.ui.say("warn", tr("The decision was not applied: {0}", telegramError(e, token)));
    }
    if (o?.requestId === req.requestId) this.finish(o);
    this.d.settled();
  }
}
