// How an OAuth connection request from the gateway is put in front of the owner, free of `vscode` so the rules are testable:
//   - the request is parsed strictly; one that cannot be read is never shown and is answered with an error (= deny);
//   - a native notification (Review / Deny) comes first, then the themed detail page, or a Quick Pick when the page cannot open;
//   - FAIL CLOSED: dismissing, closing, Escape, expiry, a window that no longer holds the workspace the request was made for,
//     and an unreadable page message are all `approve: false`;
//   - only the host decides: the page can post exactly `{type:"decide", choice, scopes}`, the message counts only when it comes
//     from the page opened for THIS request, once, while the request is live, and the scopes must be a subset of what was
//     requested AND allowed;
//   - the decision token never leaves this module: it is not part of the page model, the page HTML, any message, a log line or
//     a notification, only of the answer the gateway receives.
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { escapeHtml, visible, type DetailSession, type PageContext } from "./approval-detail.js";
import { parseConsentRequest, identityLabel, scopeInfo, OAUTH_NOT_A_SIGN_IN, type ConsentAnswer, type ConsentRequest } from "./oauth.js";

/** The most scopes the page may carry and the gate accepts. */
const MAX_SCOPES = 16;

/** A name or address from outside: whitespace flattened, control and bidirectional characters shown as escapes, bounded. */
export function shown(s: string, max = 200): string {
  const flat = visible(s.replace(/\s+/g, " ").trim());
  return flat.length > max ? `${[...flat].slice(0, max - 1).join("")}…` : flat;
}

export interface ScopeRow { scope: string; word: string; help: string; high: boolean; /** Offered as a checkbox: everything the server offers. */ offered: boolean; /** The client asked for it. */ requested: boolean; checked: boolean }

export interface ConsentModel {
  title: string;
  client: string;
  identity: string;
  clientId: string;
  dynamic: boolean;
  redirectUri: string;
  redirectHost: string;
  loopback: boolean;
  resource: string;
  workspace: string;
  expiresAtUnixMs: number;
  remainingText: string;
  scopes: ScopeRow[];
}

export interface Where { workspace: string; remote: string }

/** Scopes the person may grant: everything the server offers, whether or not the client asked for it. */
export function offeredScopes(req: ConsentRequest): string[] {
  return [...req.scopesAllowed];
}

export function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`;
}

export function consentModel(req: ConsentRequest, where: Where, now: number): ConsentModel {
  const asked = new Set(req.scopesRequested);
  const rows = offeredScopes(req).map((scope): ScopeRow => {
    const i = scopeInfo(scope);
    // What the client asked for is preselected; `control` (everything) is never preselected.
    return { scope, word: i.word, help: i.help, high: i.high, offered: true, requested: asked.has(scope), checked: asked.has(scope) && scope !== "control" };
  });
  const name = shown(req.client.display, 80);
  return {
    title: `${name} wants to connect to this workspace`,
    client: name,
    identity: shown(identityLabel(req.client.identity, shown(req.client.host, 100)), 160),
    clientId: shown(req.client.id, 300),
    dynamic: req.client.identity === "dynamic",
    redirectUri: shown(req.redirectUri, 300),
    redirectHost: shown(req.redirectHost, 100),
    loopback: req.redirectLoopback,
    resource: shown(req.resource, 300),
    workspace: `${shown(where.workspace, 120)} — ${shown(where.remote, 80)}`,
    expiresAtUnixMs: req.expiresAtUnixMs,
    remainingText: remaining(req.expiresAtUnixMs - now),
    scopes: rows,
  };
}

/** The consent page. Everything is escaped text; the CSP allows only our nonce script and local styles. Holds no token. */
export function consentHtml(ctx: PageContext, m: ConsentModel): string {
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  const e = (s: string): string => escapeHtml(visible(s));
  const facts: [string, string][] = [
    ["Client", m.client],
    ["Who it says it is", m.identity + (m.dynamic ? ". Anyone can register under any name: check the redirect address below." : "")],
    ["Client ID", m.clientId],
    ["Redirect address", m.redirectUri],
    ["Redirect host", m.redirectHost === "" ? "(none)" : m.redirectHost],
    ["Workspace", m.workspace],
    ...(m.resource !== "" ? [["MCP resource", m.resource] as [string, string]] : []),
  ];
  const dl = facts.map(([k, v]) => `<dt>${e(k)}</dt><dd>${k === "Redirect address" || k === "Redirect host" ? `<strong>${e(v)}</strong>` : e(v)}</dd>`).join("");
  const loop = m.loopback ? `<p class="warn" role="alert">The response goes to an address on this machine (${e(m.redirectHost)}). A program running on this machine can receive it.</p>` : "";
  const boxes = m.scopes.map((s, i) => {
    const id = `scope-${i}`;
    const state = s.offered ? (s.checked ? " checked" : "") : " disabled";
    const flag = s.high ? ` <span class="high">High risk</span>` : "";
    const note = s.requested ? ` <span class="scope">Asked for by the client</span>` : "";
    return `<div class="scope-row"><input type="checkbox" id="${id}" data-scope="${escapeHtml(s.scope)}"${state}><label for="${id}"><strong>${e(s.word)}</strong>${flag} — ${e(s.help)}${note}</label></div>`;
  }).join("");
  const scopes = m.scopes.length > 0 ? `<fieldset><legend>Permissions to grant</legend>${boxes}<p class="hint">Tick what this client may do. Choosing Control grants everything and locks the other boxes.</p></fieldset>` : `<p class="warn" role="alert">This server offers no permission, so it cannot be approved.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(m.title)}</title><link rel="stylesheet" href="${ctx.css}"></head>
<body data-page="oauth-consent"><main><h1>${e(m.title)}</h1><p class="lead">${escapeHtml(OAUTH_NOT_A_SIGN_IN)}</p>${loop}<dl>${dl}</dl>${scopes}
<p class="hint">Expires in <span id="countdown" data-expires="${Math.trunc(m.expiresAtUnixMs)}">${e(m.remainingText)}</span>. After that this request is denied.</p>
<div class="actions"><button type="button" data-choice="approve" id="approve">Approve</button><button type="button" class="secondary" data-choice="deny" autofocus>Deny</button></div>
<p class="hint">Closing this tab, pressing Escape or letting the request expire denies it.</p></main>
<script nonce="${ctx.nonce}" src="${ctx.js}"></script></body></html>`;
}

export interface GateResult { approve: boolean; scopes: string[]; /** Why an Approve became a Deny. */ reason?: "expired" | "workspace" }

/** The host's one-shot validation of what the page posts; see the module comment. */
export class ConsentGate {
  private bound: object | undefined;
  private done = false;
  private readonly offered: readonly string[];

  constructor(req: ConsentRequest, private readonly live: () => "ok" | "expired" | "workspace") {
    this.offered = Object.freeze(offeredScopes(req));
  }

  bind(panel: object): void { this.bound = panel; }

  /** After this nothing is accepted (the page closed, the request settled or expired). */
  close(): void { this.done = true; }

  accept(from: object, raw: unknown): GateResult | undefined {
    if (this.done || this.bound === undefined || from !== this.bound) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const keys = Object.keys(raw).sort();
    if (keys.length !== 3 || keys[0] !== "choice" || keys[1] !== "scopes" || keys[2] !== "type") return undefined;
    const type: unknown = Reflect.get(raw, "type");
    const choice: unknown = Reflect.get(raw, "choice");
    const scopes: unknown = Reflect.get(raw, "scopes");
    if (type !== "decide" || (choice !== "approve" && choice !== "deny")) return undefined;
    if (!Array.isArray(scopes) || scopes.length > MAX_SCOPES || scopes.some((s) => typeof s !== "string")) return undefined;
    if (choice === "deny") { this.done = true; return { approve: false, scopes: [] }; }
    const picked = [...new Set(scopes as string[])];
    if (picked.length === 0 || picked.length !== scopes.length || picked.some((s) => !this.offered.includes(s))) return undefined; // a forged scope never counts
    const live = this.live();
    this.done = true;
    const grant = picked.includes("control") ? [...this.offered] : this.offered.filter((s) => picked.includes(s)); // control includes every other permission
    return live === "ok" ? { approve: true, scopes: grant } : { approve: false, scopes: [], reason: live };
  }
}

export interface ConsentUi {
  /** A native, non-modal notification with Review and Deny. `undefined` when it was dismissed. */
  notify(text: string): Promise<"review" | "deny" | undefined>;
  /** Opens the themed page; throws when it cannot be opened (the flow then falls back to {@link nativeReview}). */
  openDetail(model: ConsentModel, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): DetailSession;
  /** Quick Pick questions for the fallback. */
  ask: NativeAsk;
  /** A non-modal message that says why something was denied. */
  inform(text: string): void;
}

export interface NativeAsk {
  /** Several answers; the first is the default, Cancel is last and resolves `undefined`. */
  choose(title: string, detail: string, buttons: string[]): Promise<string | undefined>;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
}

/** The Quick Pick fallback: the same facts, Deny first, then a confirm step. Resolves `undefined` for anything but an explicit approval. */
export async function nativeReview(ask: NativeAsk, m: ConsentModel): Promise<{ approve: boolean; scopes: string[] } | undefined> {
  const defaults = m.scopes.filter((s) => s.checked);
  if (defaults.length === 0) return undefined;
  const words = (rows: ScopeRow[]): string => rows.map((r) => r.word.toLowerCase()).join(", ");
  const readOnly = m.scopes.filter((s) => s.scope === "read" && s.offered);
  const facts = [
    `Client: ${m.client} (${m.identity})`,
    `Redirect address: ${m.redirectUri}`,
    ...(m.loopback ? ["Warning: the response goes to this machine; a local program can receive it."] : []),
    `Workspace: ${m.workspace}`,
    `Permissions: ${m.scopes.map((s) => `${s.word}${s.high ? " (high risk)" : ""}${s.offered ? "" : " (not allowed)"}`).join(", ")}`,
    OAUTH_NOT_A_SIGN_IN,
  ].join("\n");
  const approve = `Approve ${words(defaults)}`;
  const readOnlyLabel = "Approve read only";
  const buttons = ["Deny", approve, ...(readOnly.length === 1 && defaults.length > 1 ? [readOnlyLabel] : [])];
  const choice = await ask.choose(m.title, facts, buttons);
  if (choice !== approve && choice !== readOnlyLabel) return undefined;
  const chosen = choice === approve ? defaults : readOnly;
  if (!(await ask.confirm(`Approve ${m.client}?`, `${m.client} gets: ${words(chosen)}. You can revoke it later under Show Authorized MCP Clients.`, "Approve"))) return undefined;
  return { approve: true, scopes: chosen.map((r) => r.scope) };
}

export interface ConsentDeps {
  now(): number;
  ui: ConsentUi;
  /** Whether this window still holds the workspace identity and generation the request was made for. */
  current(req: Readonly<ConsentRequest>): boolean;
  where(): Where;
  log(line: string): void;
}

export interface PendingConsent { consentId: string; client: string; remainingText: string }

interface Entry { req: ConsentRequest; model: () => ConsentModel; review(): void }

/** All consent requests in flight, each independent of the others (keyed by consent id). */
export class OAuthConsent {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly d: ConsentDeps) {}

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => { this.listeners.delete(fn); } };
  }

  private emit(): void { for (const l of [...this.listeners]) l(); }

  /** Requests waiting for an answer in this window (the sidebar and the review command read it). */
  pending(): PendingConsent[] {
    const now = this.d.now();
    return [...this.entries.values()].map((e) => ({ consentId: e.req.consentId, client: shown(e.req.client.display, 80), remainingText: remaining(e.req.expiresAtUnixMs - now) }));
  }

  /** Opens the review of a waiting request (the notification may have gone). Returns false when none is waiting. */
  review(consentId: string): boolean {
    const e = this.entries.get(consentId);
    if (!e) return false;
    e.review();
    return true;
  }

  private life(req: ConsentRequest): "ok" | "expired" | "workspace" {
    if (this.d.now() >= req.expiresAtUnixMs) return "expired";
    return this.d.current(req) ? "ok" : "workspace";
  }

  /** The handler of the gateway's `ui.oauth.consent`. An unreadable request rejects; every other path answers, never throws. */
  present(raw: unknown): Promise<ConsentAnswer> {
    const req = parseConsentRequest(raw);
    const answer = (approve: boolean, scopes: string[]): ConsentAnswer => ({ consentId: req.consentId, decisionToken: req.decisionToken, approve, scopes: approve ? scopes : [] });
    const note = (text: string): void => { try { this.d.ui.inform(sanitizeDiagnostic(text)); } catch { /* a missing notification never changes the answer */ } };
    const id = req.consentId.slice(0, 8);
    if (this.entries.has(req.consentId)) return Promise.resolve(answer(false, []));
    const first = this.life(req);
    if (first !== "ok") {
      this.d.log(`oauth consent ${id} denied: ${first === "expired" ? "already expired" : "not this window's workspace"}`);
      return Promise.resolve(answer(false, []));
    }
    return new Promise<ConsentAnswer>((resolve) => {
      const ac = new AbortController();
      let settled = false;
      let reviewing = false;
      const timer = setTimeout(() => deny("expired"), Math.max(0, req.expiresAtUnixMs - this.d.now()));
      const gate = new ConsentGate(req, () => (ac.signal.aborted ? "expired" : this.life(req)));
      const finish = (a: GateResult | { approve: boolean; scopes: string[]; reason?: undefined }, why: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        gate.close();
        this.entries.delete(req.consentId);
        ac.abort();
        this.d.log(`oauth consent ${id} ${a.approve ? "approved" : "denied"}: ${why}`);
        if (a.reason === "workspace") note(`${shown(req.client.display, 60)} was denied: the active workspace changed before you approved. Start the connection again from the client.`);
        else if (a.reason === "expired") note(`${shown(req.client.display, 60)} was denied: the request expired. Start the connection again from the client.`);
        resolve(answer(a.approve, a.scopes));
        this.emit();
      };
      const deny = (why: string): void => finish({ approve: false, scopes: [] }, why);
      const model = (): ConsentModel => consentModel(req, this.d.where(), this.d.now());
      const review = (): void => {
        if (settled || reviewing) return;
        reviewing = true;
        let session: DetailSession | undefined;
        try {
          session = this.d.ui.openDetail(model(), (from, msg) => {
            const r = gate.accept(from, msg);
            if (r) finish(r, r.approve ? "approved on the page" : r.reason !== undefined ? `approve refused (${r.reason})` : "denied on the page");
          }, ac.signal);
        } catch (e) {
          this.d.log(`oauth consent ${id}: page unavailable (${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}); using the Quick Pick`);
        }
        if (session) {
          gate.bind(session.panel);
          void session.closed.then(() => { gate.close(); deny("page closed"); });
          return;
        }
        nativeReview(this.d.ui.ask, model()).then((r) => {
          const live = this.life(req);
          if (r && live !== "ok") finish({ approve: false, scopes: [], reason: live }, `approve refused (${live})`);
          else if (r) finish(r, "approved in the Quick Pick");
          else deny("declined in the Quick Pick");
        }, () => deny("Quick Pick failed"));
      };
      this.entries.set(req.consentId, { req, model, review });
      this.emit();
      this.d.ui.notify(`${shown(req.client.display, 60)} wants to connect to this workspace`).then((choice) => {
        if (choice === "review") review();
        else if (!reviewing) deny(choice === "deny" ? "denied in the notification" : "notification dismissed");
      }, () => { if (!reviewing) deny("notification failed"); });
    });
  }
}

