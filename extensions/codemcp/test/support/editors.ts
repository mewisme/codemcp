import { type Mock, vi } from "vitest";
import type { DialogSurface } from "../../src/ui/page-dialogs.js";
import type { EditorAdapter, Loaded, LoadResult, Outcome, SubmitContext } from "../../src/ui/editors/adapter.js";
import { EditorService, type EditorServiceDeps, type EditorTab } from "../../src/ui/editors/service.js";
import type { EditorSession } from "../../src/ui/editors/session.js";
import type { EditorKind, EditorState, EditorTarget } from "../../src/ui/editors/protocol.js";

export interface Draft { name: string; note: string }

/** An adapter over an in-memory "file": `saved` and `revision` are what another writer would change. */
export class FakeAdapter implements EditorAdapter<Draft> {
  readonly home = { route: "capabilities" as never };
  saved: Draft = { name: "saved", note: "" };
  revision = 1;
  missing: string | undefined;
  readonly writes: Draft[] = [];
  /** Holds back every read and write until released. */
  loadGate: Promise<void> | undefined;
  outcome: (ctx: SubmitContext<Draft>) => Promise<Outcome<Draft>> = async (ctx) => this.write(ctx.draft);
  private listeners: (() => void)[] = [];

  constructor(readonly kind: EditorKind = "bearer") {}

  identity(target: EditorTarget): string { return target.id ?? "new"; }
  write(draft: Draft): Outcome<Draft> {
    this.writes.push({ ...draft });
    this.saved = { ...draft };
    this.revision++;
    return { type: "done" };
  }
  /** Someone else changed the target. */
  external(saved: Draft): void {
    this.saved = saved;
    this.revision++;
    this.changed();
  }
  changed(): void { for (const l of this.listeners) l(); }
  async load(): Promise<LoadResult<Draft>> {
    const snapshot: LoadResult<Draft> = this.missing !== undefined ? { gone: this.missing } : { draft: { ...this.saved }, revision: String(this.revision), data: {}, title: "T", crumb: "C" };
    await this.loadGate;
    return snapshot;
  }
  decode(raw: unknown): Draft | undefined {
    const d = raw as Partial<Draft>;
    if (typeof d?.name !== "string" || typeof d.note !== "string" || Object.keys(d).length !== 2 || d.note.startsWith("sk-")) return undefined;
    return { name: d.name, note: d.note };
  }
  describe(draft: Draft): { primary: string; disabled?: boolean } { return { primary: "Save", ...(draft.name === "" ? { disabled: true } : {}) }; }
  submit(ctx: SubmitContext<Draft>): Promise<Outcome<Draft>> { return this.outcome(ctx); }
  compare(current: Loaded<Draft>, mine: Draft): { label: string; current: string; proposed: string }[] { return [{ label: "name", current: current.draft.name, proposed: mine.name }]; }
  watch(listener: () => void): { dispose(): void } {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== listener); } };
  }
}

export function gate(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}

export interface Tab extends EditorTab { states: EditorState[]; closed: number; last(): EditorState }

export function tab(dialogs: Partial<DialogSurface> = {}): Tab {
  const states: EditorState[] = [];
  const t: Tab = {
    states,
    closed: 0,
    last: () => states[states.length - 1] as EditorState,
    post: (s) => { states.push(structuredClone(s)); },
    close: () => { t.closed++; },
    dialogs: { confirm: async () => false, input: async () => undefined, choose: async () => undefined, reveal: async () => undefined, ...dialogs },
  };
  return t;
}

export interface Rig {
  service: EditorService; adapter: FakeAdapter; clock: { now: number }; shown: string[]; answers: unknown[];
  reveal: Mock; changed: Mock; choose: Mock; confirm: Mock;
  open(target?: EditorTarget, t?: Tab): Promise<{ id: string; session: EditorSession; tab: Tab }>;
}

export function rig(adapter = new FakeAdapter()): Rig {
  const clock = { now: 1_000_000 };
  let ids = 0;
  const shown: string[] = [];
  const answers: unknown[] = [];
  const reveal = vi.fn();
  const changed = vi.fn();
  const choose = vi.fn(async (_title: string, _note: string, items: { value?: unknown }[]) => {
    const pick = answers.shift();
    return (typeof pick === "function" ? (pick as (i: { value?: unknown }[]) => unknown)(items) : pick) as never;
  });
  const confirm = vi.fn(async () => true);
  const deps: EditorServiceDeps = {
    show: async (_kind, id) => { shown.push(id); },
    ask: () => ({ ...tab().dialogs, choose, confirm }),
    reveal,
    changed,
    newId: () => `id${++ids}`,
    log: () => undefined,
    now: () => clock.now,
  };
  const service = new EditorService(deps);
  service.register(adapter);
  /** Opens the form and attaches a ready page to it. */
  async function open(target: EditorTarget = { id: "one" }, t: Tab = tab()) {
    await service.open(adapter.kind, target);
    const id = shown[shown.length - 1] as string;
    const session = service.attach(id, adapter.kind, t) as EditorSession;
    await session.handle({ type: "editor.ready" });
    return { id, session, tab: t };
  }
  return { service, adapter, clock, shown, answers, reveal, changed, choose, confirm, open };
}

export const edit = (session: EditorSession, seq: number, name: string, note = ""): Promise<void> => session.handle({ type: "editor.draft", seq, rev: session.state().rev, draft: { name, note } });
