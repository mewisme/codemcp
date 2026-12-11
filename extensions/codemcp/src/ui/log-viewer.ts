// The read-only view of an execution log. A log is shown as a virtual document of scheme `codemcp-log` (`codemcp-log:/<id>.log`):
// such a document has no file and no editing, so it is read-only by construction, and it sits beside the work in the right panel.
// This file is free of `vscode` (the editor side is in logs.ts) so the rules can be tested: the text comes from the workspace
// host's `inspect.logRead`, a running log is re-read about once a second only while its document is visible and the document is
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

interface Loaded { text: string; running: boolean; gone: boolean }

export class LogViewer {
  /** The last text each opened log showed: what the poll compares against. */
  private readonly shown = new Map<string, string>();
  /** Text read by the poll or by `open`, handed to the next `provide` so one change costs one read. */
  private readonly handoff = new Map<string, Loaded>();
  private readonly watching = new Set<string>();
  private timer: unknown;
  private disposed = false;

  constructor(private readonly env: ViewerEnv) {}

  private async load(id: string): Promise<Loaded> {
    try {
      const r = await this.env.host("inspect.logRead", { id });
      const info = r["info"];
      const text = r["text"];
      if (typeof text !== "string") return { text: gone(), running: false, gone: true };
      const running = typeof info === "object" && info !== null && Reflect.get(info, "state") === "running";
      return { text, running, gone: false };
    } catch (e) {
      // An unknown or cleared id is an InvalidRequest from the host; anything else means the host is not there.
      const code: unknown = typeof e === "object" && e !== null ? Reflect.get(e, "code") : undefined;
      const gonelike = code === "InvalidRequest" || (e instanceof Error && /no longer|unknown|cleared|expired|not found/i.test(e.message));
      return gonelike ? { text: gone(), running: false, gone: true } : { text: unavailable(), running: false, gone: true };
    }
  }

  /** The text of the document for this log id (called by the editor whenever it needs the document). */
  async provide(id: string): Promise<string> {
    const loaded = this.handoff.get(id) ?? (await this.load(id));
    this.handoff.delete(id);
    this.shown.set(id, loaded.text);
    if (loaded.running && !this.disposed) { this.watching.add(id); this.arm(); }
    else this.watching.delete(id);
    return loaded.text;
  }

  /** Opens a log in the right panel. False (with a message) when it no longer exists. */
  async open(id: string): Promise<boolean> {
    const loaded = await this.load(id);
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
    for (const id of ids) if (this.shown.has(id)) this.env.changed(id);
  }

  /** Every log was cleared: no open document may keep showing text that is no longer stored. */
  clearedAll(): void {
    this.handoff.clear();
    for (const id of [...this.shown.keys()]) {
      this.watching.delete(id);
      this.env.changed(id);
    }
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
      const loaded = await this.load(id);
      if (this.disposed) return;
      if (!loaded.running) this.watching.delete(id);
      if (loaded.text !== this.shown.get(id)) {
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

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.env.clearTimeout(this.timer);
    this.timer = undefined;
    this.watching.clear();
    this.handoff.clear();
    this.shown.clear();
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
