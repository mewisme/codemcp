// The life of one open form editor: take the page's draft, review, detect that the target changed, submit once. No vscode import.
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../../i18n.js";
import { runWithSurface, type DialogSurface } from "../page-dialogs.js";
import type { EditorAdapter, Loaded, Outcome } from "./adapter.js";
import type { DraftRecord, DraftStore } from "./drafts.js";
import type { EditorBanner, EditorPageMessage, EditorState, EditorStatus, ReviewModel, ReviewRow } from "./protocol.js";

export interface SessionDeps {
  drafts: DraftStore;
  /** Keys with a write in flight, shared by every session. */
  locks: Set<string>;
  post(state: EditorState): void;
  dialogs: DialogSurface;
  /** Closes the tab. */
  close(): void;
  /** A write succeeded: show the result and hand a created object to the editor that asked for it. */
  done(outcome: Extract<Outcome<unknown>, { type: "done" }>, record: DraftRecord): void;
  log(line: string): void;
  /** A write ended, however it ended: a session whose tab closed under it can be let go now. */
  settled?(): void;
  now?(): number;
}

/** How long a review or comparison must have been on screen before an answer counts: a double-click is not a decision. */
export const REVIEW_ARM_MS = 500;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
type SessionMessage = Exclude<EditorPageMessage, { type: `dialog.${string}` }>;

export class EditorSession<D = unknown> {
  private loaded: Loaded<D> | undefined;
  private status: EditorStatus = "loading";
  private rev = 1;
  private banner: EditorBanner | undefined;
  private errors: Record<string, string> = {};
  private review: (ReviewModel & { token: number }) | undefined;
  private conflict: { current: Loaded<D>; rows: ReviewRow[] } | undefined;
  private tokens = 0;
  /** When the review or comparison now shown was first posted. */
  private askedAt: number | undefined;
  /** When a review or comparison was last left: the second click of a double-click lands on what replaced it. */
  private leftAt: number | undefined;
  /** Actions still running: a repeated press must not run one twice. */
  private readonly acting = new Set<string>();
  /** The page holds a value the decoder refused; nothing may be submitted until it is changed. */
  private refused = false;
  private gone = "";
  private focus: string | undefined;
  private subs: { dispose(): void }[] = [];
  private closed = false;
  /** The draft was dropped under the tab: nothing can be written from it any more. */
  private retired = false;
  /** The data changed during a write; it is read again when the write ends. */
  private stale = false;
  /** Only the latest read counts. */
  private reads = 0;

  constructor(private readonly adapter: EditorAdapter<D>, private readonly record: DraftRecord, private d: SessionDeps) {
    this.focus = record.target.field;
    const sub = adapter.watch?.(() => { void this.refresh(); });
    if (sub) this.subs.push(sub);
  }

  get pending(): boolean { return this.record.pending; }
  /** A write is in flight. */
  get busy(): boolean { return this.status === "busy"; }
  /** No tab shows it. */
  get detached(): boolean { return this.closed; }

  /** The tab closed during a write: nothing is posted until another tab takes the session over. */
  hide(): void { this.closed = true; }

  /** The document was opened again while its write still ran: the same session serves the new tab. */
  rebind(d: SessionDeps): void {
    this.d = d;
    this.closed = false;
  }

  /** The draft was dropped under an open tab. A write already in flight ends; nothing further is accepted. */
  retire(reason: string): void {
    this.retired = true;
    this.gone = reason;
    this.record.pending = false;
    if (this.busy) return;
    this.status = "gone";
    this.publish();
  }

  dispose(): void {
    this.closed = true;
    for (const s of this.subs) s.dispose();
    this.subs = [];
  }

  /** A search result or another entry point asked for one field of the already open tab. */
  reveal(field: string): void {
    this.focus = field;
    this.publish();
  }

  /** An editor this one opened created something: select it in the draft. */
  receive(from: DraftRecord["kind"], created: string): void {
    if (!this.adapter.receive || this.record.draft === undefined) return;
    this.setDraft(this.adapter.receive(this.record.draft as D, from, created));
    this.rev++;
    // What was reviewed or compared is no longer what would be written.
    if (this.status === "review" || this.status === "conflict") this.leaveReview();
    void this.refresh();
  }

  async start(): Promise<void> {
    if (this.loaded) { this.publish(); return; }
    await this.refresh();
  }

  /** Reads the target again. The draft and the revision it was started from are kept: a change is found at submit. */
  async refresh(): Promise<void> {
    if (this.retired) { this.publish(); return; }
    // Our own write changes the data too; it is read when the write has ended.
    if (this.busy) { this.stale = true; return; }
    const read = ++this.reads;
    const result = await this.load();
    if (this.closed || read !== this.reads || this.retired) return;
    if (result === undefined) { this.publish(); return; }
    if ("gone" in result) { this.status = "gone"; this.gone = result.gone; this.publish(); return; }
    const clean = this.record.draft === undefined || !this.record.pending;
    const before = this.loaded?.revision;
    let replaced = false;
    this.loaded = result;
    this.record.title = result.title;
    // An untouched tab follows the saved values; an edited one keeps its own.
    if (clean) {
      if (!same(this.record.draft, result.draft)) { this.record.draft = result.draft; this.rev++; replaced = true; }
      this.record.revision = result.revision;
    }
    this.setPending(!same(this.record.draft, result.draft));
    if (this.status === "loading" || this.status === "gone") this.status = "editing";
    else if (this.status === "review" && (replaced || before !== result.revision)) this.leaveReview();
    else if (this.status === "conflict") this.conflict = { current: result, rows: this.adapter.compare?.(result, this.record.draft as D) ?? [] };
    this.publish();
  }

  private leaveReview(): void {
    if (this.status === "review" || this.status === "conflict") this.leftAt = (this.d.now ?? Date.now)();
    this.status = "editing";
    this.review = undefined;
    this.conflict = undefined;
  }

  async handle(message: SessionMessage): Promise<void> {
    switch (message.type) {
      case "editor.ready":
        // A page that (re)loaded numbers its changes from one again and no longer holds a refused value.
        this.record.seq = 0;
        if (this.refused) { this.refused = false; this.banner = undefined; }
        return this.start();
      case "editor.draft": return this.take(message.seq, message.rev, message.draft);
      case "editor.submit": return this.justLeft() ? undefined : this.submit(false);
      case "editor.confirm":
        if (this.status === "review" && this.review?.token === message.token && this.armed()) await this.submit(true);
        return;
      case "editor.back":
        if (this.status === "review" || this.status === "conflict") { this.leaveReview(); this.publish(); }
        return;
      case "editor.resolve": return this.resolve(message.how);
      case "editor.discard":
        if (!this.justLeft()) this.discard();
        return;
      case "editor.close": return this.requestClose();
      case "editor.action": return this.act(message.id, message.arg);
    }
  }

  private armed(): boolean {
    return this.askedAt !== undefined && (this.d.now ?? Date.now)() - this.askedAt >= REVIEW_ARM_MS;
  }

  private justLeft(): boolean {
    return this.leftAt !== undefined && (this.d.now ?? Date.now)() - this.leftAt < REVIEW_ARM_MS;
  }

  private take(seq: number, base: number, raw: unknown): void {
    if (this.status === "loading" || this.status === "gone") return;
    // A change that cannot be taken must not stay on screen: a new revision puts the host's draft back on the page.
    if (this.status === "busy" || base !== this.rev || seq <= this.record.seq) { this.rev++; this.publish(); return; }
    this.record.seq = seq;
    const draft = this.adapter.decode(raw);
    if (draft === undefined) {
      this.refused = true;
      this.leaveReview();
      this.banner = { tone: "error", title: t("editor.shell.value_refused") };
      this.publish();
      return;
    }
    this.refused = false;
    this.setDraft(draft);
    this.errors = {};
    this.banner = undefined;
    this.leaveReview();
    this.publish();
  }

  private setDraft(draft: D): void {
    this.record.draft = draft;
    this.setPending(this.loaded !== undefined && !same(draft, this.loaded.draft));
  }

  private setPending(pending: boolean): void {
    this.d.drafts.setPending(this.record, pending);
  }

  /** Submit from the button, the shortcut or a confirmed review. Ignored while anything else is in progress. */
  async submit(confirmed: boolean): Promise<void> {
    if (this.status !== (confirmed ? "review" : "editing") || this.refused || !this.loaded || this.record.draft === undefined) return;
    const draft = this.record.draft as D;
    if (this.adapter.describe(draft, this.loaded).disabled) return;
    const key = `${this.adapter.kind}:${(this.adapter.lockKey ?? this.adapter.identity).call(this.adapter, this.record.target)}`;
    if (this.d.locks.has(key)) { this.banner = { tone: "warn", title: t("editor.shell.already_saving") }; this.publish(); return; }
    this.d.locks.add(key);
    // A read still under way started before this write.
    this.reads++;
    this.status = "busy";
    this.banner = undefined;
    this.errors = {};
    this.publish();
    try {
      const current = await this.adapter.load(this.record.target);
      if ("gone" in current) { this.status = "gone"; this.gone = current.gone; return; }
      if (current.revision !== this.record.revision) {
        this.conflict = { current, rows: this.adapter.compare?.(current, draft) ?? [] };
        this.review = undefined;
        this.status = "conflict";
        return;
      }
      this.loaded = current;
      const outcome = await runWithSurface(this.d.dialogs, () => this.adapter.submit({ target: this.record.target, draft, loaded: current, dialogs: this.d.dialogs, confirmed }));
      await this.apply(outcome);
    } catch (e) {
      this.fail(e);
    } finally {
      this.d.locks.delete(key);
      if (this.retired) this.status = "gone";
      else if (this.stale) await this.refresh();
      this.stale = false;
      this.publish();
      this.d.settled?.();
    }
  }

  private async apply(outcome: Outcome<D>): Promise<void> {
    // Still busy while the new baseline is read, so nothing else is accepted in between.
    if (outcome.type !== "continue") this.status = "editing";
    this.review = undefined;
    switch (outcome.type) {
      case "cancelled":
        return;
      case "review":
        this.status = "review";
        this.review = { ...outcome.review, token: ++this.tokens };
        return;
      case "errors":
        this.errors = outcome.errors ?? {};
        this.banner = outcome.banner;
        return;
      case "continue": {
        if (outcome.target) { this.record.target = outcome.target; this.record.identity = `${this.record.kind}|${this.adapter.identity(outcome.target)}`; }
        // Read the new baseline: what was written must not count as a conflict, and the rest stays in the draft.
        const result = await this.load();
        this.status = "editing";
        if (result !== undefined && "gone" in result) { this.status = "gone"; this.gone = result.gone; return; }
        if (result) {
          this.loaded = result;
          this.record.title = result.title;
          this.record.revision = result.revision;
          this.record.draft = outcome.draft ?? result.draft;
          this.setPending(!same(this.record.draft, result.draft));
          this.rev++;
        } else if (outcome.draft !== undefined) {
          this.setDraft(outcome.draft);
          this.rev++;
        }
        // A failed read keeps its own message unless the write had one.
        this.banner = outcome.banner ?? this.banner;
        return;
      }
      case "done":
        this.record.pending = false;
        // Removed first: whatever happens while showing the result, this draft cannot be written twice.
        this.d.drafts.remove(this.record.id);
        this.d.done(outcome, this.record);
        if (!this.closed) this.d.close();
        return;
    }
  }

  private async resolve(how: "reload" | "rebase"): Promise<void> {
    if (this.status !== "conflict" || !this.conflict || !this.armed()) return;
    const { current } = this.conflict;
    this.leaveReview();
    this.loaded = current;
    this.record.revision = current.revision;
    if (how === "reload") { this.record.draft = current.draft; this.rev++; }
    this.setPending(!same(this.record.draft, current.draft));
    this.publish();
  }

  private discard(): void {
    if (this.status === "busy") return;
    this.record.pending = false;
    this.d.drafts.remove(this.record.id);
    this.d.close();
  }

  /** The Close button and the close shortcut: a clean tab closes at once, an edited one asks what to keep. */
  async requestClose(): Promise<void> {
    if (!this.record.pending || this.status === "gone") { this.d.close(); return; }
    if (this.status === "busy") return;
    const choice = await this.d.dialogs.choose<"keep" | "discard">(t("editor.shell.close_title"), t("editor.shell.close_note"), [
      { label: t("editor.shell.close_keep"), description: t("editor.shell.close_keep_detail"), value: "keep" },
      { label: t("editor.shell.close_discard"), value: "discard" },
    ], t("editor.shell.close_confirm"));
    if (choice === "keep") this.d.close();
    else if (choice === "discard") this.discard();
  }

  private async act(id: string, arg: string | undefined): Promise<void> {
    if (this.status !== "editing" || !this.adapter.action || !this.loaded || this.record.draft === undefined) return;
    const before = this.record.draft;
    const ctx = { draftId: this.record.id, target: this.record.target, draft: before as D, loaded: this.loaded, dialogs: this.d.dialogs };
    const running = JSON.stringify([id, arg]);
    if (this.acting.has(running)) return;
    this.acting.add(running);
    try {
      const result = await runWithSurface(this.d.dialogs, async () => this.adapter.action?.(id, arg, ctx));
      if (!result || this.closed || this.busy) return;
      // An answer computed from a draft that has changed since would undo that change.
      if (result.draft !== undefined && this.record.draft === before && this.status === "editing") { this.setDraft(result.draft); this.refused = false; this.rev++; }
      if (result.reload) await this.refresh();
      this.banner = result.banner ?? (result.reload ? this.banner : undefined);
    } catch (e) {
      this.fail(e);
    } finally {
      this.acting.delete(running);
    }
    this.publish();
  }

  private async load(): Promise<Loaded<D> | { gone: string } | undefined> {
    try {
      return await this.adapter.load(this.record.target);
    } catch (e) {
      this.fail(e);
      return undefined;
    }
  }

  private fail(e: unknown): void {
    const message = sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));
    this.d.log(`form editor ${this.adapter.kind}: ${message}`);
    if (this.status === "busy") this.status = "editing";
    this.banner = { tone: "error", title: t("editor.shell.failed"), text: message };
  }

  state(): EditorState {
    const loaded = this.loaded;
    const description = loaded && this.record.draft !== undefined ? this.adapter.describe(this.record.draft as D, loaded) : undefined;
    return {
      kind: this.adapter.kind,
      title: loaded?.title ?? this.record.title,
      crumb: loaded?.crumb ?? "",
      status: this.status,
      rev: this.rev,
      draft: this.record.draft ?? null,
      data: loaded?.data ?? null,
      pending: this.record.pending,
      errors: { ...description?.errors, ...this.errors },
      ...(this.status === "gone" ? { banner: { tone: "warn" as const, title: this.gone } } : this.banner ? { banner: this.banner } : {}),
      ...(this.review ? { review: this.review } : {}),
      ...(this.conflict ? { conflict: { rows: this.conflict.rows } } : {}),
      primary: { label: description?.primary ?? t("editor.shell.save"), disabled: !description || description.disabled === true || this.refused || this.status !== "editing" },
      ...(description?.footnote !== undefined ? { footnote: description.footnote } : {}),
      ...(this.focus !== undefined ? { focus: this.focus } : {}),
    };
  }

  private publish(): void {
    if (this.closed) return;
    if (this.status === "review" || this.status === "conflict") this.askedAt ??= (this.d.now ?? Date.now)();
    else this.askedAt = undefined;
    this.d.post(this.state());
  }
}
