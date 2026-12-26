// Questions that start on the Control Center page are asked on the page, as a modal dialog over it. A command that the page ran
// (a button, a form save) executes inside `runWithSurface`, so the confirmations, input boxes and choices it opens reach the page
// that asked; the same command run from the Command Palette has no surface and uses the editor's own dialogs. No vscode import here.
import { AsyncLocalStorage } from "node:async_hooks";
import { DIALOG_INPUT_LIMIT, DIALOG_TEXT_LIMIT, type DialogAnswer, type DialogHostMessage, type DialogLine } from "./dialog-types.js";
import type { Choice } from "./operations-flow.js";
import { isDangerButton } from "./danger-buttons.js";

export interface InputRequest {
  title: string;
  prompt: string;
  value?: string;
  password?: boolean;
  /** A text of several lines (a pasted reply, a comment): the page shows a text area. The editor's own input box has one line. */
  multiline?: boolean;
  /** The label of the page dialog's sending button, instead of OK. */
  submit?: string;
  /** An error text keeps the question open; `undefined` accepts the value. */
  validate?(v: string): string | undefined;
}

/** Where a question is asked. `confirm` is `true` only for an explicit yes; `input` and `choose` are `undefined` for Cancel. */
export interface DialogSurface {
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  input(o: InputRequest): Promise<string | undefined>;
  /** The value of the chosen line; an information line (no value) or Cancel is `undefined`. */
  /** `button` names the confirming button when "Apply" would say something untrue. */
  choose<T>(title: string, note: string, items: Choice<T>[], button?: string): Promise<T | undefined>;
  /** Shows values the person can copy one by one until they close it. */
  reveal(title: string, note: string, copies: { label: string; text: string }[]): Promise<void>;
}

interface Lease { live: boolean; surface: DialogSurface }
const scope = new AsyncLocalStorage<Lease>();

/** Runs `fn` so that every question it asks (directly or after an await) goes to `surface`, until `fn` settles. */
export async function runWithSurface<T>(surface: DialogSurface, fn: () => PromiseLike<T>): Promise<T> {
  const lease: Lease = { live: true, surface };
  try { return await scope.run(lease, fn); } finally { lease.live = false; }
}

/** The page that started the running command, if any. Work that outlives the command no longer sees it. */
export function currentSurface(): DialogSurface | undefined {
  const lease = scope.getStore();
  return lease?.live === true ? lease.surface : undefined;
}

type Open = Extract<DialogHostMessage, { type: "dialog.open" }>;
type Value = boolean | string | number | undefined;
interface Pending {
  kind: Open["kind"];
  settle(v: Value): void;
  validate?: (v: string) => string | undefined;
  /** How many values of a choice or reveal the person can pick or copy; the longest text of an input. */
  size: number;
  /** A one-time value the person has not dismissed yet is asked again elsewhere when the page goes away. */
  fallback?: () => Promise<Value>;
  copy?: (index: number) => void;
}

export interface PageDialogDeps {
  post(m: DialogHostMessage): void;
  /** Whether the page can show a dialog right now; a hidden page is asked nothing. */
  visible(): boolean;
  /** Used when the page cannot show the question. */
  native: DialogSurface;
  /** Writes the clipboard for a `reveal` dialog. */
  copy(text: string): Promise<void>;
}

/** The host side of the page's dialogs: one open at a time, each answered once, all closed as a refusal when the page goes away. */
export class PageDialogs {
  private pending = new Map<string, Pending>();
  private chain: Promise<unknown> = Promise.resolve();
  private seq = 0;
  private epoch = 0;

  constructor(private readonly d: PageDialogDeps) {}

  readonly surface: DialogSurface = {
    confirm: (title, detail, button) => this.ask({ kind: "confirm", size: 0 }, (id): Open => ({ type: "dialog.open", id, kind: "confirm", title, detail, button, danger: isDangerButton(button) }), () => this.d.native.confirm(title, detail, button)) as Promise<boolean>,
    input: (o) => this.ask({ kind: "input", size: o.multiline === true ? DIALOG_TEXT_LIMIT : DIALOG_INPUT_LIMIT, ...(o.validate ? { validate: o.validate } : {}) }, (id): Open => ({ type: "dialog.open", id, kind: "input", title: o.title, prompt: o.prompt, value: o.value ?? "", password: o.password === true, multiline: o.multiline === true, ...(o.submit !== undefined ? { submit: o.submit } : {}) }), () => this.d.native.input(o)) as Promise<string | undefined>,
    choose: async <T>(title: string, note: string, items: Choice<T>[], button?: string): Promise<T | undefined> => {
      const lines = items.map((i): DialogLine => ({ label: i.label, ...(i.description !== undefined ? { description: i.description } : {}), ...(i.detail !== undefined ? { detail: i.detail } : {}), ...(i.separator === true || i.value === undefined ? { separator: true as const } : i.selected === true ? { selected: true as const } : {}) }));
      const at = await this.ask({ kind: "choose", size: items.length }, (id): Open => ({ type: "dialog.open", id, kind: "choose", title, note, items: lines, ...(button !== undefined ? { button } : {}) }), () => this.d.native.choose(title, note, items).then((v) => items.findIndex((i) => i.value !== undefined && i.value === v)));
      return typeof at === "number" ? items[at]?.value : undefined;
    },
    reveal: async (title, note, copies) => {
      await this.ask({ kind: "reveal", size: copies.length, copy: (i) => { const c = copies[i]; if (c) void this.d.copy(c.text).catch(() => undefined); } }, (id): Open => ({ type: "dialog.open", id, kind: "reveal", title, note, items: copies }), () => this.d.native.reveal(title, note, copies).then(() => undefined));
    },
  };

  private ask(p: Omit<Pending, "settle">, open: (id: string) => Open, native: () => Promise<Value>): Promise<Value> {
    const epoch = this.epoch;
    const run = async (): Promise<Value> => {
      // Closed while it waited its turn: refused, like the dialogs that were open.
      if (epoch !== this.epoch) return p.kind === "confirm" ? false : undefined;
      if (!this.d.visible()) return native();
      const id = `d${++this.seq}`;
      return new Promise((resolve) => {
        this.pending.set(id, { ...p, settle: resolve, ...(p.kind === "reveal" ? { fallback: native } : {}) });
        this.d.post(open(id));
      });
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }

  /** What the page answered. An id that is not open, or an answer of the other kind, is ignored. */
  answer(m: DialogAnswer): void {
    const p = this.pending.get(m.id);
    if (!p) return;
    switch (m.type) {
      case "dialog.confirm":
        if (p.kind === "confirm") this.finish(m.id, m.accepted);
        return;
      case "dialog.input": {
        if (p.kind !== "input") return;
        if (m.value === null) { this.finish(m.id, undefined); return; }
        if (m.value.length > p.size) return;
        const problem = p.validate?.(m.value);
        if (problem !== undefined) { this.d.post({ type: "dialog.invalid", id: m.id, text: problem.slice(0, 300) }); return; }
        this.finish(m.id, m.value);
        return;
      }
      case "dialog.pick":
        if (p.kind === "choose" && (m.index === null || m.index < p.size)) this.finish(m.id, m.index ?? undefined);
        else if (p.kind === "reveal" && m.index === null) this.finish(m.id, undefined);
        return;
      case "dialog.copy":
        if (p.kind === "reveal" && m.index < p.size) p.copy?.(m.index);
        return;
    }
  }

  /** The page is gone, hidden or reloaded: everything open or waiting is refused (a confirmation is a No, the rest is cancelled). */
  closeAll(): void {
    this.epoch++;
    for (const [id, p] of [...this.pending]) {
      if (!p.fallback) { this.finish(id, undefined); continue; }
      this.pending.delete(id);
      this.d.post({ type: "dialog.close", id });
      void p.fallback().then(p.settle, () => p.settle(undefined));
    }
  }

  private finish(id: string, value: Value): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.d.post({ type: "dialog.close", id });
    p.settle(p.kind === "confirm" ? value === true : value);
  }
}
