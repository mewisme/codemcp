// Which form editor tabs exist: one document per target, drafts that outlive a closed tab, and the pages that list them.
// No vscode import: the host shell (vscode.ts) gives it a way to open a document.
import { t } from "../../i18n.js";
import type { Route } from "../presentation/actions.js";
import type { DialogSurface } from "../page-dialogs.js";
import type { EditorAdapter } from "./adapter.js";
import { DRAFT_TTL_MS, DraftStore, type DraftRecord } from "./drafts.js";
import { draftLabel, draftName } from "./drafts-block.js";
import { EditorSession, type SessionDeps } from "./session.js";
import { isEditorKind, type EditorKind, type EditorState, type EditorTarget } from "./protocol.js";

export interface EditorServiceDeps {
  /** Opens or reveals the tab of this document (`vscode.openWith`). */
  show(kind: EditorKind, id: string): Promise<void>;
  /** Asks in the surface the command came from. */
  ask(): DialogSurface;
  /** The Control Center shows what was just written. */
  /** `id` is the saved object's own id, for the page to focus its row. */
  reveal(route: Route, tab?: string, id?: string): void;
  /** Drafts appeared, changed or expired: pages listing them redraw. */
  changed(): void;
  newId(): string;
  log(line: string): void;
  now?(): number;
}

export interface DraftSummary {
  id: string;
  kind: EditorKind;
  title: string;
  /** What the draft calls the object, to tell equal titles apart. Never a secret: drafts hold none. */
  name?: string;
  /** The scope and id of what is being edited, less what the title already says. */
  target?: string;
  /** The page that lists this draft. */
  route: Route;
  tab?: string;
  open: boolean;
  /** Set for a closed tab. */
  expiresAt?: number;
}

/** What a session needs from the tab that shows it. */
export interface EditorTab { post(state: EditorState): void; dialogs: DialogSurface; close(): void }

export class EditorService {
  private readonly adapters = new Map<EditorKind, EditorAdapter>();
  private readonly sessions = new Map<string, EditorSession>();
  /** The tab each session posts to, so a closed tab cannot take down the one that replaced it. */
  private readonly tabs = new Map<string, EditorTab>();
  private readonly locks = new Set<string>();
  /** Closed drafts of an existing object follow its data, to be dropped when it is deleted. */
  private readonly followed = new Map<string, { dispose(): void }>();
  readonly drafts: DraftStore;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly d: EditorServiceDeps) {
    this.drafts = new DraftStore(d.now, () => {
      for (const id of this.followed.keys()) if (!this.drafts.has(id)) this.unfollow(id);
      this.schedule();
      d.changed();
    });
  }

  register<D>(adapter: EditorAdapter<D>): void {
    this.adapters.set(adapter.kind, adapter as EditorAdapter);
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const id of [...this.followed.keys()]) this.unfollow(id);
    for (const s of this.sessions.values()) s.dispose();
    this.sessions.clear();
    this.tabs.clear();
    this.drafts.removeWhere(() => true);
  }

  /**
   * The one way any entry point opens a form. An existing object always reuses its document; a new one offers to resume the
   * draft of the same flow before starting another.
   */
  async open(kind: EditorKind, target: EditorTarget = {}, from?: { origin: string }): Promise<void> {
    const adapter = this.adapters.get(kind);
    if (!isEditorKind(kind) || !adapter) return;
    const identity = `${kind}|${adapter.identity(target)}`;
    const existing = this.drafts.list().filter((r) => r.identity === identity);
    // A create form another editor opened and nobody typed into yet is the one a repeated press asks for.
    let record = target.id !== undefined ? existing[0] : from ? existing.find((r) => r.origin === from.origin && !r.pending) : undefined;
    if (target.id === undefined && existing.length > 0 && !from) {
      const now = this.d.now?.() ?? Date.now();
      const summaries = existing.map((r) => this.summary(r, adapter.home));
      const choice = await this.d.ask().choose<DraftRecord | "new">(t("editor.shell.resume_title"), "", [
        ...existing.map((r, i) => {
          const label = draftLabel(summaries[i]!, now, summaries);
          return { label: t("editor.shell.resume", { title: label.title }), description: label.detail, value: r };
        }),
        { label: t("editor.shell.start_new"), value: "new" as const },
      ], t("editor.shell.continue"));
      if (choice === undefined) return;
      if (choice !== "new") record = choice;
    }
    if (!record) {
      record = { id: this.d.newId(), kind, target: { ...target }, identity, title: t("editor.shell.untitled"), seq: 0, pending: false, ...(from ? { origin: from.origin } : {}) };
      this.drafts.add(record);
    }
    // A resumed draft returns to where it was asked for this time.
    if (target.backend !== undefined) record.target = { ...record.target, backend: target.backend };
    if (target.field !== undefined) {
      record.target = { ...record.target, field: target.field };
      this.sessions.get(record.id)?.reveal(target.field);
    }
    await this.d.show(record.kind, record.id);
  }

  async resume(id: string): Promise<void> {
    const r = this.drafts.get(id);
    if (r) await this.d.show(r.kind, r.id);
  }

  /** Asks first, in the surface the command came from: what is discarded cannot be brought back. */
  async discard(id: string): Promise<void> {
    const r = this.drafts.get(id);
    if (!r) return;
    const home = this.adapters.get(r.kind)?.home;
    if (r.pending) {
      // Named as its row names it, so the question is about the draft that was pointed at.
      const named = home ? draftName(this.summary(r, home), this.allDrafts()) : { title: r.title, ids: [] };
      const title = named.ids.length === 0 ? named.title : `${named.title} (${named.ids.join(" · ")})`;
      if (!(await this.d.ask().confirm(t("editor.shell.discard_title", { title }), t("editor.shell.discard_note"), t("editor.shell.close_discard")))) return;
    }
    const open = this.sessions.get(id);
    if (open) open.drop();
    else this.drafts.remove(id);
  }

  /** The drafts to list on one Control Center page: only those holding something not yet applied. */
  draftsFor(route: Route, tab: string | undefined): DraftSummary[] {
    return this.allDrafts().filter((s) => s.route === route && (s.tab === undefined || s.tab === tab));
  }

  /** Every draft of this window holding something not yet applied, for one recovery list. */
  allDrafts(): DraftSummary[] {
    return this.drafts.list().flatMap((r) => {
      const home = this.adapters.get(r.kind)?.home;
      return r.pending && home ? [this.summary(r, home)] : [];
    });
  }

  private summary(r: DraftRecord, home: EditorAdapter["home"]): DraftSummary {
    const draft = typeof r.draft === "object" && r.draft !== null ? r.draft as Record<string, unknown> : {};
    // A new MCP server or model is named by the id typed into it.
    const typed = [draft["name"], draft["label"], draft["id"]].find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim();
    // The title of an edit usually is or names what was opened; saying that again tells no drafts apart.
    const said = (x: string): boolean => r.target.id !== undefined && (r.title === x || r.title.endsWith(` ${x}`) || r.title.includes(`“${x}”`));
    const name = typed === undefined || said(typed) ? undefined : typed;
    const target = [r.target.scope, r.target.id].filter((x): x is string => x !== undefined && x !== "" && !said(x)).join(" / ");
    return {
      id: r.id, kind: r.kind, title: r.title, route: home.route, open: r.closedAt === undefined,
      ...(home.tab !== undefined ? { tab: home.tab } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(target !== "" ? { target } : {}),
      ...(r.closedAt !== undefined ? { expiresAt: r.closedAt + DRAFT_TTL_MS } : {}),
    };
  }

  /** A tab for the document `id` opened. Undefined when there is no such draft (expired, another window, a forged URI). */
  attach(id: string, kind: string, tab: EditorTab): EditorSession | undefined {
    const record = this.drafts.get(id);
    const adapter = record ? this.adapters.get(record.kind) : undefined;
    if (!record || !adapter || record.kind !== kind) return undefined;
    const running = this.sessions.get(id);
    // A reopened page numbers its changes from one again.
    record.seq = 0;
    const deps: SessionDeps = {
      drafts: this.drafts, locks: this.locks, log: this.d.log, post: tab.post, dialogs: tab.dialogs, close: tab.close,
      done: (outcome, r) => {
        if (r.origin !== undefined && outcome.created !== undefined) this.handBack(r.origin, r.kind, outcome.created);
        else if (outcome.focus) this.d.reveal(outcome.focus.route, outcome.focus.tab, outcome.focus.id);
        this.d.changed();
      },
      settled: () => { if (this.sessions.get(id)?.detached) this.release(id); },
      ...(this.d.now ? { now: this.d.now } : {}),
    };
    // A write still running keeps its session: a second one would show the draft as editable under it.
    let session: EditorSession;
    if (running?.busy) {
      running.rebind(deps);
      session = running;
    } else {
      running?.dispose();
      session = new EditorSession(adapter, record, deps);
    }
    this.unfollow(id);
    this.sessions.set(id, session);
    this.tabs.set(id, tab);
    this.drafts.setOpen(id, true);
    return session;
  }

  /** The tab closed. `tab` is the one that closed, when it may already have been replaced. */
  detach(id: string, session: EditorSession, tab?: EditorTab): void {
    if (this.sessions.get(id) !== session) { session.dispose(); return; }
    if (tab !== undefined && this.tabs.get(id) !== tab) return;
    if (session.busy) session.hide();
    else this.release(id);
  }

  private release(id: string): void {
    this.sessions.get(id)?.dispose();
    this.sessions.delete(id);
    this.tabs.delete(id);
    this.drafts.setOpen(id, false);
    this.follow(id);
  }

  private follow(id: string): void {
    const r = this.drafts.get(id);
    const adapter = r && this.adapters.get(r.kind);
    // A create form under a parent (a model to add to one endpoint) goes with that parent.
    if (!r || (r.target.id === undefined && r.target.scope === undefined) || !adapter?.watch) return;
    this.followed.set(id, adapter.watch(() => { void this.verify(id); }));
  }

  private unfollow(id: string): void {
    this.followed.get(id)?.dispose();
    this.followed.delete(id);
  }

  private async verify(id: string): Promise<void> {
    const r = this.drafts.get(id);
    if (!r || r.closedAt === undefined) return;
    try {
      const result = await this.adapters.get(r.kind)?.load(r.target);
      if (result && "gone" in result && r.closedAt !== undefined) this.drafts.remove(id);
    } catch {
      // A failed read says nothing about the target; reopening tries again.
    }
  }

  /** What an editor opened by another has created goes into that one's draft, whether its tab is open or not. */
  private handBack(origin: string, from: EditorKind, created: string): void {
    const session = this.sessions.get(origin);
    const record = this.drafts.get(origin);
    if (session) session.receive(from, created);
    else if (record?.draft !== undefined) {
      const receive = this.adapters.get(record.kind)?.receive;
      if (receive) { record.draft = receive(record.draft, from, created); this.drafts.setPending(record, true); }
    }
    if (record) void this.d.show(record.kind, record.id);
  }

  /** Drops drafts whose target can no longer be written (a workspace root left the window, trust was withdrawn). */
  drop(predicate: (target: EditorTarget, kind: EditorKind) => boolean): void {
    for (const r of this.drafts.removeWhere((x) => predicate(x.target, x.kind))) this.sessions.get(r.id)?.retire(t("editor.shell.expired"));
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const at = this.drafts.nextExpiry();
    this.timer = at === undefined ? undefined : setTimeout(() => this.drafts.sweep(), Math.max(1000, at - (this.d.now?.() ?? Date.now()) + 50));
  }
}
