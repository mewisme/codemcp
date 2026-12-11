// The read-only view of an execution log. A log is shown as a virtual document of scheme `codemcp-log` (`codemcp-log:/<id>.log`):
// such a document has no file and no editing, so it is read-only by construction, and it sits beside the work in the right panel.
// This file is free of `vscode` (the editor side is in logs.ts) so the rules can be tested: the text comes from the workspace
// host's `inspect.logRead` (bounded pages, assembled here; a clear starts the read again), a running log is re-read about once a second only while its document is visible and the document is
// told to redraw only when the text really changed, and a log that was cleared or has expired shows one line instead of an error.
import { tr } from "../i18n.js";
import type { LogInfo } from "../workspace/exec-log.js";
import { agoBare } from "./presentation/copy.js";
import { sourceWord } from "./presentation/logs-blocks.js";
import type { Choice } from "./operations-flow.js";

export const LOG_SCHEME = "codemcp-log";
export const POLL_MS = 1000;
const ID = /^[A-Za-z0-9._-]{1,80}$/;

export const logUri = (id: string): string => `${LOG_SCHEME}:/${id}.log`;

/** The log id a document uri names, or undefined for anything else. */
export function logIdOf(scheme: string, path: string): string | undefined {
  if (scheme !== LOG_SCHEME) return undefined;
  const m = /^\/([^/]+)\.log$/.exec(path);
  return m && ID.test(m[1]!) ? m[1] : undefined;
}

const gone = (): string => `# ${tr("This log was cleared or has expired. Nothing is stored for it any more. The run it belonged to was not affected.")}\n`;
const unavailable = (): string => `# ${tr("The workspace host did not answer, so this log cannot be read right now. Open it again from Operations once the host is back.")}\n`;

export interface ViewerEnv {
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Shows the document of this log beside the editor in use (without taking the focus). */
  show(id: string): Promise<void>;
  /** Whether the document of this log is visible in some editor right now. */
  visible(id: string): boolean;
  /** Tells the editor the text of this log changed; it asks `provide` again. */
  changed(id: string): void;
  info(message: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

interface Loaded { text: string; running: boolean; gone: boolean; epoch: number; next: number }
/** The text already shown for one open document, so a refresh asks only for the bytes after `next`. Dropped when the document closes or the logs are cleared. */
type Doc = Loaded;
/** Pages of one read, a bound far above the biggest stored log (8 MiB in pages of 192 KiB) so a misbehaving host cannot keep a read going. */
const MAX_PAGES = 512;
/** A log that is cleared again and again while it is read is shown as unavailable after this many restarts. */
const MAX_RESTARTS = 4;

const goneLoaded = (): Loaded => ({ text: gone(), running: false, gone: true, epoch: 0, next: 0 });
const unavailableLoaded = (): Loaded => ({ text: unavailable(), running: false, gone: true, epoch: 0, next: 0 });

export class LogViewer {
  /** What each open document shows now. Evicted on close and on clear. */
  private readonly docs = new Map<string, Doc>();
  /** The documents that were provided and not closed since: they are told to redraw. Holds ids only, never text. */
  private readonly known = new Set<string>();
  /** Text read by the poll or by `open`, handed to the next `provide` so one change costs one read. */
  private readonly handoff = new Map<string, Loaded>();
  private readonly watching = new Set<string>();
  /** Bumped by a close (per id) and by a clear (all): an answer that was asked for before is dropped when it arrives. */
  private readonly versions = new Map<string, number>();
  private cleared = 0;
  private timer: unknown;
  private disposed = false;

  constructor(private readonly env: ViewerEnv) {}

  private stamp(id: string): string {
    return `${this.cleared}.${this.versions.get(id) ?? 0}`;
  }

  private forget(id: string): void {
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    this.docs.delete(id);
    this.handoff.delete(id);
    this.watching.delete(id);
  }

  /** Reads the log in bounded pages, continuing after what `from` already holds; a log cleared meanwhile is read again from its start. */
  private async load(id: string, from?: Doc): Promise<Loaded> {
    const base = from !== undefined && !from.gone ? from : undefined;
    let restarts = 0;
    const parts: string[] = base ? [base.text] : [];
    let epoch = base?.epoch;
    let offset = base?.next ?? 0;
    let running = false;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      let r: Record<string, unknown>;
      try {
        r = await this.env.host("inspect.logRead", { id, offset, ...(epoch !== undefined ? { epoch } : {}) });
      } catch (e) {
        // An unknown or cleared id is an InvalidRequest from the host; Conflict means the log was rewritten (cleared) while it was read; anything else means the host is not there.
        const code: unknown = typeof e === "object" && e !== null ? Reflect.get(e, "code") : undefined;
        if (code === "Conflict") {
          if (++restarts > MAX_RESTARTS) return unavailableLoaded();
          parts.length = 0;
          epoch = undefined;
          offset = 0;
          pages = -1;
          continue;
        }
        const gonelike = code === "InvalidRequest" || (e instanceof Error && /no longer|unknown|cleared|expired|not found/i.test(e.message));
        return gonelike ? goneLoaded() : unavailableLoaded();
      }
      const info = r["info"];
      const text = r["text"];
      const next = r["next"];
      const ep = r["epoch"];
      if (typeof text !== "string" || typeof next !== "number" || typeof ep !== "number") return goneLoaded();
      parts.push(text);
      epoch = ep;
      offset = next;
      running = typeof info === "object" && info !== null && Reflect.get(info, "state") === "running";
      if (r["eof"] === true) break;
    }
    return { text: parts.length === 1 ? parts[0]! : parts.join(""), running, gone: false, epoch: epoch ?? 0, next: offset };
  }

  /** The text of the document for this log id (called by the editor whenever it needs the document). */
  async provide(id: string): Promise<string> {
    const stamp = this.stamp(id);
    const loaded = this.handoff.get(id) ?? (await this.load(id, this.docs.get(id)));
    this.handoff.delete(id);
    if (this.disposed || stamp !== this.stamp(id)) return loaded.text;
    this.known.add(id);
    this.docs.set(id, loaded);
    if (loaded.running) { this.watching.add(id); this.arm(); }
    else this.watching.delete(id);
    return loaded.text;
  }

  /** Opens a log in the right panel. False (with a message) when it no longer exists. */
  async open(id: string): Promise<boolean> {
    let loaded: Loaded;
    let stamp: string;
    let tries = 0;
    do {
      stamp = this.stamp(id);
      loaded = await this.load(id);
    } while (stamp !== this.stamp(id) && ++tries < 2); // cleared or closed while it loaded: read it again
    if (loaded.gone) { this.env.info(tr("CodeMCP: that log was cleared or has expired.")); return false; }
    this.handoff.set(id, loaded);
    try {
      await this.env.show(id);
    } finally {
      // When the editor already had the document it does not ask again; the handoff must not stay as a stale answer.
      this.handoff.delete(id);
    }
    return true;
  }

  /** The editor made some documents visible (a tab was selected again): a log that was hidden may have grown meanwhile. */
  visibleChanged(ids: readonly string[]): void {
    for (const id of ids) if (this.known.has(id)) this.env.changed(id);
  }

  /** The editor closed the document of this log: nothing of it is kept and no answer still on its way is used. */
  closed(id: string): void {
    this.known.delete(id);
    this.forget(id);
  }

  /** Every log was cleared: no open document may keep showing text that is no longer stored, and no text is kept for any of them. */
  clearedAll(): void {
    this.cleared++;
    this.docs.clear();
    this.handoff.clear();
    this.watching.clear();
    for (const id of [...this.known]) this.env.changed(id);
  }

  private arm(): void {
    if (this.timer !== undefined || this.disposed || this.watching.size === 0) return;
    this.timer = this.env.setTimeout(() => { this.timer = undefined; void this.tick(); }, POLL_MS);
  }

  private async tick(): Promise<void> {
    for (const id of [...this.watching]) {
      if (this.disposed) return;
      this.handoff.delete(id);
      if (!this.env.visible(id)) { this.watching.delete(id); continue; }
      const stamp = this.stamp(id);
      const shown = this.docs.get(id);
      const loaded = await this.load(id, shown);
      if (this.disposed) return;
      if (stamp !== this.stamp(id)) continue; // closed or cleared while it was read: that answer is not for this document any more
      if (!loaded.running) this.watching.delete(id);
      const same = shown !== undefined && shown.gone === loaded.gone && shown.epoch === loaded.epoch && shown.next === loaded.next && (!loaded.gone || shown.text === loaded.text);
      if (!same) {
        this.handoff.set(id, loaded);
        this.env.changed(id);
      }
    }
    this.arm();
  }

  /** Ids that are being refreshed right now (for tests and diagnostics). */
  get polling(): number {
    return this.watching.size;
  }

  /** How many documents hold text right now (for tests and diagnostics). */
  get retained(): number {
    return this.docs.size;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.env.clearTimeout(this.timer);
    this.timer = undefined;
    this.watching.clear();
    this.handoff.clear();
    this.docs.clear();
    this.known.clear();
  }
}

/** The log a command argument names: a log id, or the operation or process a log belongs to. */
export function resolveLog(logs: readonly LogInfo[], arg: string): LogInfo | undefined {
  const direct = logs.find((l) => l.id === arg);
  if (direct) return direct;
  let best: LogInfo | undefined;
  for (const l of logs) if ((l.ref === arg || l.operationId === arg) && (best === undefined || l.startedAt > best.startedAt)) best = l;
  return best;
}

/** The Quick Pick lines of the newest logs. */
export function logChoices(logs: readonly LogInfo[], now: number): Choice<string>[] {
  return logs.slice(0, 50).map((l) => ({
    label: `${sourceWord(l.source)}: ${l.title}`,
    description: `${l.state === "running" ? tr("running") : l.status ?? tr("ended")} · ${agoBare(now - l.startedAt)}`,
    value: l.id,
  }));
}
