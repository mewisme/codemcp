// How "may this connection follow you to the workspace that is active now?" is put in front of the owner, free of `vscode` so the
// rules are testable. An OAuth grant is approved for one workspace; when its client calls a tool after the owner moved to another
// one, the gateway refuses the call and asks here (`ui.oauth.rebind`). Only the grant's workspace changes: its permissions, tokens
// and expiry stay as they were.
//   - the request is parsed strictly; one that cannot be read is never shown and is answered with an error (= deny);
//   - FAIL CLOSED: closing the page, Escape, expiry, a window that no longer holds the workspace the request was made for, a page
//     that cannot be opened or rendered and an unreadable page message are all `approve: false` (always an answer, never a hang);
//   - only the host decides: the page can post exactly `{type:"decide", choice}`, the message counts only when it comes from the
//     page opened for THIS request, once, while the request is live;
//   - the decision token never leaves this module: it is not part of the page model, the page HTML, any message, a log line or a
//     notification, only of the answer the gateway receives;
//   - one page is open at a time; further requests wait their turn.
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { escapeHtml, remaining, visible, type PageContext } from "./approval-detail.js";
import { shown, type Where } from "./oauth-consent.js";
import { parseRebindRequest, identityLabel, scopeInfo, type RebindAnswer, type RebindRequest } from "./oauth.js";
import { bundleJson, tr } from "../i18n.js";

export interface RebindModel {
  title: string;
  client: string;
  identity: string;
  clientId: string;
  workspace: string;
  /** The grant had a workspace of its own (otherwise it was approved before workspaces were recorded). */
  hadWorkspace: boolean;
  scopes: { word: string; help: string; high: boolean }[];
  expiresAtUnixMs: number;
  remainingText: string;
}

export function rebindModel(req: RebindRequest, where: Where, now: number): RebindModel {
  const name = shown(req.client.display, 80);
  return {
    title: tr("{0} asks to continue in this workspace", name),
    client: name,
    identity: shown(identityLabel(req.client.identity, shown(req.client.host, 100)), 160),
    clientId: shown(req.client.id, 300),
    workspace: `${shown(where.workspace, 120)} — ${shown(where.remote, 80)}`,
    hadWorkspace: req.fromWorkspace !== "",
    scopes: req.scopes.map((s) => { const i = scopeInfo(s); return { word: i.word, help: i.help, high: i.high }; }),
    expiresAtUnixMs: req.expiresAtUnixMs,
    remainingText: remaining(req.expiresAtUnixMs - now),
  };
}

/** The page. Everything is escaped text; the CSP allows only our nonce script and local styles. Holds no token. */
export function rebindHtml(ctx: PageContext, m: RebindModel): string {
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  const e = (s: string): string => escapeHtml(visible(s));
  const facts: [string, string, boolean][] = [
    [tr("Client"), m.client, false],
    [tr("Who it says it is"), m.identity, false],
    [tr("Client ID"), m.clientId, false],
    [tr("Workspace"), m.workspace, true],
  ];
  const dl = facts.map(([k, v, strong]) => `<dt>${e(k)}</dt><dd>${strong ? `<strong>${e(v)}</strong>` : e(v)}</dd>`).join("");
  const scopes = m.scopes.length > 0
    ? `<fieldset><legend>${e(tr("What it keeps being allowed to do"))}</legend><ul>${m.scopes.map((s) => `<li><strong>${e(s.word)}</strong>${s.high ? ` <span class="high">${e(tr("High risk"))}</span>` : ""} — ${e(s.help)}</li>`).join("")}</ul></fieldset>`
    : "";
  const [before, after = ""] = tr("Expires in {0}. After that this request is denied.", "{0}").split("{0}");
  const lead = m.hadWorkspace
    ? tr("This connection was approved for another workspace, and the client just tried to use a tool here. If you approve, it keeps the same permissions but from now on works in this workspace instead.")
    : tr("This connection has no workspace of its own, and the client just tried to use a tool here. If you approve, it keeps the same permissions but works in this workspace.");
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(m.title)}</title><link rel="stylesheet" href="${ctx.css}"></head>
<body data-page="oauth-rebind"><main><h1>${e(m.title)}</h1><p class="lead">${e(lead)}</p>
<p class="warn" role="note">${e(tr("Only approve this if you started it. Denying leaves the connection where it was; it will not ask again for a minute."))}</p><dl>${dl}</dl>${scopes}
<p class="hint">${e(before ?? "")}<span id="countdown" data-expires="${Math.trunc(m.expiresAtUnixMs)}">${e(m.remainingText)}</span>${e(after)}</p>
<div class="actions"><button type="button" data-choice="approve" id="approve">${e(tr("Approve"))}</button><button type="button" class="secondary" data-choice="deny" autofocus>${e(tr("Deny"))}</button></div>
<p class="hint">${e(tr("Closing this tab, pressing Escape or letting the request expire denies it."))}</p></main>
<script nonce="${ctx.nonce}" type="application/json" id="l10n">${bundleJson()}</script>
<script nonce="${ctx.nonce}" src="${ctx.js}"></script></body></html>`;
}

export interface RebindVerdict { approve: boolean; /** Why an Approve became a Deny. */ reason?: "expired" | "workspace" }

/** The host's one-shot validation of what the page posts; see the module comment. */
export class RebindGate {
  private bound: object | undefined;
  private done = false;

  constructor(private readonly live: () => "ok" | "expired" | "workspace") {}

  bind(panel: object): void { this.bound = panel; }

  /** After this nothing is accepted (the page closed, the request settled or expired). */
  close(): void { this.done = true; }

  accept(from: object, raw: unknown): RebindVerdict | undefined {
    if (this.done || this.bound === undefined || from !== this.bound) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const keys = Object.keys(raw).sort();
    if (keys.length !== 2 || keys[0] !== "choice" || keys[1] !== "type") return undefined;
    const type: unknown = Reflect.get(raw, "type");
    const choice: unknown = Reflect.get(raw, "choice");
    if (type !== "decide" || (choice !== "approve" && choice !== "deny")) return undefined;
    this.done = true;
    if (choice === "deny") return { approve: false };
    const live = this.live();
    return live === "ok" ? { approve: true } : { approve: false, reason: live };
  }
}

/** The page as the editor opened it. */
export interface RebindSession {
  /** Identity of the page; messages are accepted only from this object. */
  panel: object;
  /** Settles when the page is gone (closed by the user or by us). */
  closed: Promise<void>;
}

export interface RebindUi {
  /** Opens the themed page; throws when it cannot be opened or rendered (the request is then denied). */
  openDetail(model: RebindModel, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): RebindSession;
  /** A non-modal message that says why a request was denied or what was done. */
  inform(level: "info" | "warn", text: string): void;
}

export interface RebindDeps {
  now(): number;
  ui: RebindUi;
  /** Whether this window still holds the workspace identity and generation the request was made for. */
  current(req: Readonly<RebindRequest>): boolean;
  where(): Where;
  log(line: string): void;
}

interface Entry { req: RebindRequest; open(): void; cancel(why: string): void }

/** All the rebind requests in flight, each independent of the others; one page is open at a time, the rest queue. */
export class OAuthRebind {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: string[] = [];

  constructor(private readonly d: RebindDeps) {}

  /** Denies every request still waiting (the workspace host went away, the lease was lost or the extension deactivates). */
  cancelAll(why = "cancelled"): void {
    this.queue.length = 0; // nothing waiting may open a page on its way to being denied
    for (const e of [...this.entries.values()]) e.cancel(why);
  }

  private life(req: RebindRequest): "ok" | "expired" | "workspace" {
    if (this.d.now() >= req.expiresAtUnixMs) return "expired";
    return this.d.current(req) ? "ok" : "workspace";
  }

  private pump(): void {
    if (this.queue.length === 0 || [...this.entries.values()].some((e) => this.opened.has(e.req.requestId))) return;
    const next = this.queue.shift();
    if (next !== undefined) this.entries.get(next)?.open();
  }

  /** Requests whose page is on screen. */
  private readonly opened = new Set<string>();

  /** The handler of the gateway's `ui.oauth.rebind`. An unreadable request rejects; every other path answers, never throws. */
  present(raw: unknown): Promise<RebindAnswer> {
    const req = parseRebindRequest(raw);
    const answer = (approve: boolean): RebindAnswer => ({ requestId: req.requestId, decisionToken: req.decisionToken, approve });
    const note = (level: "info" | "warn", text: string): void => { try { this.d.ui.inform(level, sanitizeDiagnostic(text)); } catch { /* a missing notification never changes the answer */ } };
    const id = req.requestId.slice(0, 8);
    const who = shown(req.client.display, 60);
    if (this.entries.has(req.requestId)) return Promise.resolve(answer(false)); // a repeated id never makes a second answer
    const first = this.life(req);
    if (first !== "ok") {
      this.d.log(`oauth rebind ${id} denied: ${first === "expired" ? "already expired" : "not this window's workspace"}`);
      return Promise.resolve(answer(false));
    }
    return new Promise<RebindAnswer>((resolve) => {
      const ac = new AbortController();
      let settled = false;
      const timer = setTimeout(() => finish({ approve: false }, "expired"), Math.max(0, req.expiresAtUnixMs - this.d.now()));
      const gate = new RebindGate(() => (ac.signal.aborted ? "expired" : this.life(req)));
      const finish = (v: RebindVerdict, why: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        gate.close();
        this.entries.delete(req.requestId);
        this.opened.delete(req.requestId);
        const q = this.queue.indexOf(req.requestId);
        if (q >= 0) this.queue.splice(q, 1);
        ac.abort();
        this.d.log(`oauth rebind ${id} ${v.approve ? "approved" : "denied"}: ${why}`);
        if (v.approve) note("info", tr("{0} now works in this workspace. Ask it to try again.", who));
        else if (v.reason === "workspace") note("warn", tr("{0} was not moved: the active workspace changed before you approved.", who));
        else if (v.reason === "expired") note("warn", tr("{0} was not moved: the request expired.", who));
        resolve(answer(v.approve));
        this.pump();
      };
      const entry: Entry = {
        req,
        cancel: (why) => finish({ approve: false }, why),
        open: () => {
          if (settled) return;
          let session: RebindSession;
          try {
            session = this.d.ui.openDetail(rebindModel(req, this.d.where(), this.d.now()), (from, msg) => {
              const v = gate.accept(from, msg);
              if (v) finish(v, v.approve ? "approved on the page" : v.reason !== undefined ? `approve refused (${v.reason})` : "denied on the page");
            }, ac.signal);
          } catch (e) {
            const why = sanitizeDiagnostic(e instanceof Error ? e.message : "error");
            this.d.log(`oauth rebind ${id}: page failed to open (${why})`);
            note("warn", tr("{0} was not moved: the approval page could not be opened.", who));
            finish({ approve: false }, `page failed to open (${why})`);
            return;
          }
          this.opened.add(req.requestId);
          gate.bind(session.panel);
          void session.closed.then(() => { gate.close(); finish({ approve: false }, "page closed without an answer"); });
        },
      };
      this.entries.set(req.requestId, entry);
      this.queue.push(req.requestId);
      this.pump();
    });
  }
}
