// The lifecycle of the visible terminals CodeMCP creates for commands it runs. Free of `vscode` (the editor is reached through
// the small `TerminalHost` port) so every rule is testable with a fake host and a fake clock.
//
// The manager owns ONLY terminals it created. A terminal is a display of a run, never the run: closing one (by the person or by
// cleanup) never touches the process, its output artifact or its operation record, and a finished process and a finished
// display are separate facts. A terminal whose process is still running, whose end could not be verified, that is the active
// terminal or that is pinned is never closed by cleanup.
import type { TerminalFinish, TerminalInfo, TerminalSink } from "./editor-api.js";
import { t } from "../i18n.js";
import { maskSecrets, secretValues } from "./redact.js";

export const REVEAL_POLICIES = ["never", "onError", "first", "always"] as const;
export type RevealPolicy = (typeof REVEAL_POLICIES)[number];

export interface TerminalSettings {
  /** Close finished terminals automatically (quota and age). Manual cleanup always works. */
  cleanupEnabled: boolean;
  /** How many finished terminals may stay open; more are closed oldest first, as far as they are eligible. */
  maxCompleted: number;
  successTtlMs: number;
  failureTtlMs: number;
  revealPolicy: RevealPolicy;
  /** Close the eligible finished terminals when the extension deactivates. */
  cleanupOnDeactivate: boolean;
}

const MINUTE = 60_000;
export const TERMINAL_LIMITS = {
  maxCompleted: { min: 1, max: 100, default: 5 },
  successTtlMinutes: { min: 1, max: 1440, default: 10 },
  failureTtlMinutes: { min: 1, max: 10_080, default: 30 },
} as const;
export const SWEEP_INTERVAL_MS = 60_000;
/** What a terminal nobody has looked at keeps: older text is dropped (and said so), so a hidden terminal cannot hold output without bound. */
export const HIDDEN_BUFFER_CHARS = 256 * 1024;

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  cleanupEnabled: true,
  maxCompleted: TERMINAL_LIMITS.maxCompleted.default,
  successTtlMs: TERMINAL_LIMITS.successTtlMinutes.default * MINUTE,
  failureTtlMs: TERMINAL_LIMITS.failureTtlMinutes.default * MINUTE,
  revealPolicy: "onError",
  cleanupOnDeactivate: true,
};

export interface TerminalSettingsReading {
  settings: TerminalSettings;
  /** Why something the user set was ignored, in words of the editor's language. */
  problems: string[];
}

const int = (v: unknown, min: number, max: number): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

/** Reads the terminal settings through `get(key, default)` (key without the `codemcp.` prefix). An invalid value keeps its default, an invalid switch counts as off, and both are reported. */
export function readTerminalSettings(get: <T>(key: string, fallback: T) => T): TerminalSettingsReading {
  const problems: string[] = [];
  const bool = (key: string, fallback: boolean): boolean => {
    const v: unknown = get<unknown>(key, fallback);
    if (typeof v === "boolean") return v;
    problems.push(t("ui.terminals.setting_boolean", { key: `codemcp.${key}`, used: "false" }));
    return false;
  };
  const num = (key: string, lim: { min: number; max: number; default: number }): number => {
    const v = int(get<unknown>(key, lim.default), lim.min, lim.max);
    if (v !== undefined) return v;
    problems.push(t("ui.terminals.setting_number", { key: `codemcp.${key}`, min: String(lim.min), max: String(lim.max), used: String(lim.default) }));
    return lim.default;
  };
  const revealRaw: unknown = get<unknown>("terminal.reveal", "onError");
  let revealPolicy: RevealPolicy = "onError";
  if (typeof revealRaw === "string" && (REVEAL_POLICIES as readonly string[]).includes(revealRaw)) revealPolicy = revealRaw as RevealPolicy;
  else problems.push(t("ui.terminals.setting_choice", { key: "codemcp.terminal.reveal", choices: REVEAL_POLICIES.join(", "), used: revealPolicy }));
  return {
    settings: {
      cleanupEnabled: bool("terminal.cleanup.enabled", true),
      maxCompleted: num("terminal.cleanup.maxCompleted", TERMINAL_LIMITS.maxCompleted),
      successTtlMs: num("terminal.cleanup.successTtlMinutes", TERMINAL_LIMITS.successTtlMinutes) * MINUTE,
      failureTtlMs: num("terminal.cleanup.failureTtlMinutes", TERMINAL_LIMITS.failureTtlMinutes) * MINUTE,
      revealPolicy,
      cleanupOnDeactivate: bool("terminal.cleanup.onDeactivate", true),
    },
    problems,
  };
}

/** One terminal the editor created for the manager. */
export interface TerminalHandle {
  /** The editor's own object; `onClose` and `active` speak in these. */
  readonly raw: object;
  /** Shows the terminal panel on this terminal. */
  show(preserveFocus: boolean): void;
  /** Closes the terminal in the editor. */
  dispose(): void;
  /** Writes text to the terminal (only after the host called `onOpen`). */
  fire(text: string): void;
}

export interface Subscription { dispose(): void }

/** The editor primitives the manager needs; `editor.ts` implements them with public VS Code APIs. */
export interface TerminalHost {
  /** Creates a pseudoterminal without showing it. `onOpen` is called when it can take text. */
  create(name: string, hooks: { onOpen(): void }): TerminalHandle;
  active(): object | undefined;
  onClose(listener: (raw: object) => void): Subscription;
  onActive(listener: () => void): Subscription;
}

export type TerminalState = "running" | "completed";
export type TerminalOutcome = "success" | "failure" | "unverified";

/** What the Operations page may know about a managed terminal. */
export interface TerminalView {
  id: number;
  title: string;
  operationId: string | undefined;
  state: TerminalState;
  outcome: TerminalOutcome | undefined;
  pinned: boolean;
  /** Whether automatic cleanup and manual cleanup may close it right now. */
  eligible: boolean;
  finishedAt: number | undefined;
}

interface Entry {
  id: number;
  title: string;
  info: TerminalInfo;
  handle: TerminalHandle;
  state: TerminalState;
  outcome: TerminalOutcome | undefined;
  createdAt: number;
  finishedAt: number | undefined;
  pinned: boolean;
  opened: boolean;
  /** Text written before the terminal could take it (bounded). */
  hidden: string[];
  hiddenChars: number;
  droppedChars: number;
  /** Closed or disposed: nothing more is written, the handle is never disposed again. */
  gone: boolean;
  mask: (s: string) => string;
}

export interface TerminalManagerOptions {
  now?: () => number;
  reading?: TerminalSettingsReading;
  /** Told why settings the user wrote are ignored, once for each change of what is wrong. */
  onProblems?: (problems: readonly string[]) => void;
  sweepIntervalMs?: number;
}

export interface CleanupResult { closed: number; kept: number }

export class TerminalLifecycleManager {
  private readonly entries = new Map<number, Entry>();
  private seq = 0;
  private settings: TerminalSettings = DEFAULT_TERMINAL_SETTINGS;
  /** The setting problems reported last, so an unrelated change does not report them again. */
  private reported = "";
  private timer: NodeJS.Timeout | undefined;
  private readonly subs: Subscription[];
  private firstRevealed = false;
  private disposed = false;
  private readonly now: () => number;
  private readonly sweepMs: number;

  constructor(private readonly host: TerminalHost, private readonly o: TerminalManagerOptions = {}) {
    this.now = o.now ?? Date.now;
    if (o.reading) this.accept(o.reading);
    this.sweepMs = o.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.subs = [host.onClose((raw) => this.closedByUser(raw)), host.onActive(() => this.sweep())];
  }

  configure(r: TerminalSettingsReading): void {
    this.accept(r);
    this.sweep();
  }

  private accept(r: TerminalSettingsReading): void {
    this.settings = r.settings;
    const said = r.problems.join("\n");
    if (said === this.reported) return;
    this.reported = said;
    if (r.problems.length > 0) this.o.onProblems?.(r.problems);
  }

  /** Creates a terminal for one run. It is not shown unless the reveal policy says so. */
  open(title: string, info: TerminalInfo = {}): TerminalSink {
    const secrets = secretValues(process.env);
    const mask = (s: string): string => maskSecrets(s, secrets);
    const id = ++this.seq;
    // `handle` is assigned right after creation; the host calls `onOpen` later.
    const entry: Entry = { id, title: mask(title), info, handle: undefined as unknown as TerminalHandle, state: "running", outcome: undefined, createdAt: this.now(), finishedAt: undefined, pinned: false, opened: false, hidden: [], hiddenChars: 0, droppedChars: 0, gone: false, mask };
    entry.handle = this.host.create(entry.title, { onOpen: () => this.opened(entry) });
    this.entries.set(id, entry);
    this.ensureTimer();
    if (this.settings.revealPolicy === "always" || (this.settings.revealPolicy === "first" && !this.firstRevealed)) {
      this.firstRevealed = true;
      entry.handle.show(true);
    }
    return {
      write: (text) => this.write(entry, text),
      finish: (statusLine, meta) => this.finish(entry, statusLine, meta),
      dispose: () => this.disposeEntry(entry),
    };
  }

  private opened(e: Entry): void {
    if (e.opened || e.gone) return;
    e.opened = true;
    if (e.droppedChars > 0) e.handle.fire(`[CodeMCP] ${e.droppedChars} earlier characters were not kept\r\n`);
    for (const text of e.hidden.splice(0)) e.handle.fire(text);
    e.hiddenChars = 0;
  }

  private write(e: Entry, text: string): void {
    if (e.gone || text.length === 0) return;
    // A pseudoterminal moves down for a line feed but not back to the first column.
    const shown = e.mask(text).replace(/\r?\n/g, "\r\n");
    if (e.opened) {
      e.handle.fire(shown);
      return;
    }
    e.hidden.push(shown);
    e.hiddenChars += shown.length;
    while (e.hiddenChars > HIDDEN_BUFFER_CHARS && e.hidden.length > 0) {
      const over = e.hiddenChars - HIDDEN_BUFFER_CHARS;
      const first = e.hidden[0]!;
      if (first.length <= over) {
        e.hidden.shift();
        e.hiddenChars -= first.length;
        e.droppedChars += first.length;
      } else {
        e.hidden[0] = first.slice(over);
        e.hiddenChars -= over;
        e.droppedChars += over;
      }
    }
  }

  private finish(e: Entry, statusLine: string, meta: TerminalFinish | undefined): void {
    if (e.state === "completed") return; // exactly once: a second finish changes nothing
    e.state = "completed";
    e.outcome = meta?.outcome ?? "failure";
    e.finishedAt = this.now();
    this.write(e, statusLine + "\r\n");
    if (!e.gone && (e.outcome !== "success") && this.settings.revealPolicy === "onError") e.handle.show(true);
    this.sweep();
  }

  /** Whether cleanup may close `e` now: finished, its end verified, not pinned and not the terminal the person is looking at. */
  private eligible(e: Entry): boolean {
    if (e.state !== "completed" || e.outcome === "unverified" || e.pinned) return false;
    const a = this.host.active();
    return a === undefined || a !== e.handle.raw;
  }

  private expired(e: Entry): boolean {
    const ttl = e.outcome === "success" ? this.settings.successTtlMs : this.settings.failureTtlMs;
    return e.finishedAt !== undefined && this.now() - e.finishedAt >= ttl;
  }

  /** Automatic cleanup: expired terminals, then the oldest eligible ones beyond the limit. Does nothing when switched off. */
  sweep(): void {
    if (!this.settings.cleanupEnabled || this.disposed) return;
    for (const e of [...this.entries.values()]) if (this.eligible(e) && this.expired(e)) this.disposeEntry(e);
    const done = [...this.entries.values()].filter((e) => e.state === "completed");
    let excess = done.length - this.settings.maxCompleted;
    if (excess <= 0) return;
    // Oldest finish first; the creation order breaks a tie, so the choice never depends on map or clock resolution.
    for (const e of done.filter((x) => this.eligible(x)).sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0) || a.id - b.id)) {
      if (excess <= 0) break;
      this.disposeEntry(e);
      excess--;
    }
    // Without enough eligible candidates the limit is exceeded for now; the next sweep or focus change tries again.
  }

  /** The manual action: closes every eligible finished terminal, whatever its age. */
  cleanup(): CleanupResult {
    let closed = 0;
    let kept = 0;
    for (const e of [...this.entries.values()]) {
      if (e.state !== "completed") continue;
      if (this.eligible(e)) { this.disposeEntry(e); closed++; } else kept++;
    }
    return { closed, kept };
  }

  list(): TerminalView[] {
    return [...this.entries.values()].map((e) => ({ id: e.id, title: e.title, operationId: e.info.operationId, state: e.state, outcome: e.outcome, pinned: e.pinned, eligible: this.eligible(e), finishedAt: e.finishedAt }));
  }

  /** Shows the terminal of an operation (by its call id or by the id of the call that started it). Moves focus: the person asked. */
  reveal(operationId: string, parentId?: string): boolean {
    const hit = [...this.entries.values()].reverse().find((e) => e.info.operationId !== undefined && (e.info.operationId === operationId || e.info.operationId === parentId));
    if (!hit) return false;
    hit.handle.show(false);
    return true;
  }

  pin(id: number, pinned: boolean): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    e.pinned = pinned;
    return true;
  }

  /** Closes one terminal in the editor, once. The run it displayed is not touched. */
  private disposeEntry(e: Entry): void {
    if (e.gone) return;
    e.gone = true;
    e.hidden = [];
    e.hiddenChars = 0;
    this.entries.delete(e.id);
    e.handle.dispose();
    this.stopTimerWhenIdle();
  }

  private closedByUser(raw: object): void {
    for (const e of this.entries.values()) {
      if (e.handle.raw !== raw) continue;
      e.gone = true; // the editor already closed it
      e.hidden = [];
      e.hiddenChars = 0;
      this.entries.delete(e.id);
      this.stopTimerWhenIdle();
      return;
    }
  }

  private ensureTimer(): void {
    if (this.timer !== undefined || this.disposed) return;
    this.timer = setInterval(() => this.sweep(), this.sweepMs);
    this.timer.unref?.();
  }

  private stopTimerWhenIdle(): void {
    if (this.entries.size > 0 || this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Deactivation: stops the timer and the editor hooks; closes eligible finished terminals when the setting says so. Running terminals are left alone. */
  dispose(): void {
    if (this.disposed) return;
    if (this.settings.cleanupOnDeactivate) for (const e of [...this.entries.values()]) if (this.eligible(e)) this.disposeEntry(e);
    this.disposed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const s of this.subs) s.dispose();
    this.subs.length = 0;
  }
}
