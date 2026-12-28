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

/** Several ordinary (never secret) fields asked as one question. */
export interface FieldsRequest {
  title: string;
  prompt: string;
  fields: { label: string; value: string; validate?(v: string): string | undefined }[];
}

/** A surface without a form asks one field after another; cancelling any of them cancels the question. */
export async function askEach(surface: Pick<DialogSurface, "input">, o: FieldsRequest): Promise<string[] | undefined> {
  const values: string[] = [];
  for (const f of o.fields) {
    const v = await surface.input({ title: f.label, prompt: o.prompt, value: f.value, ...(f.validate ? { validate: f.validate } : {}) });
    if (v === undefined) return undefined;
    values.push(v);
  }
  return values;
}

/** Where a question is asked. `confirm` is `true` only for an explicit yes; `input` and `choose` are `undefined` for Cancel. */
export interface DialogSurface {
  /** The values in the order of the fields. */
  fields?(o: FieldsRequest): Promise<string[] | undefined>;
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
type Value = boolean | string | string[] | number | undefined;
interface Pending {
  kind: Open["kind"];
  settle(v: Value): void;
  validate?: (v: string) => string | undefined;
  validateAll?: (values: string[]) => string | undefined;
  /** How many values of a choice or reveal the person can pick or copy; the longest text of an input. */
  size: number;
  /** A one-time value the person has not dismissed yet is asked again elsewhere when the page goes away. */
  fallback?: () => Promise<Value>;
  /** Ordinary text being typed: it outlives a hidden page and is asked again with what was typed so far. */
  kept?: Extract<Open, { kind: "input" | "fields" }>;
  copy?: (index: number) => Promise<void>;
}

export interface PageDialogDeps {
  post(m: DialogHostMessage): void;
  /** Whether the page can show a dialog right now; a hidden page is asked nothing. */
  visible(): boolean;
  /** Used when the page cannot show the question. */
  native: DialogSurface;
  /** Writes the clipboard for a `reveal` dialog; a rejection is shown on the page. */
  copy(text: string): Promise<void>;
  /** The page can report what is typed (`dialog.edit`), so a non-secret input survives the page being hidden. */
  keepText?: boolean;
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
    fields: (o) => this.ask(
      { kind: "fields", size: o.fields.length, validateAll: (values) => { for (const [i, f] of o.fields.entries()) { const problem = f.validate?.(values[i] ?? ""); if (problem !== undefined) return `${f.label}: ${problem}`; } return undefined; } },
      (id): Open => ({ type: "dialog.open", id, kind: "fields", title: o.title, prompt: o.prompt, fields: o.fields.map((f) => ({ label: f.label, value: f.value })) }),
      () => askEach(this.d.native, o),
    ) as Promise<string[] | undefined>,
    choose: async <T>(title: string, note: string, items: Choice<T>[], button?: string): Promise<T | undefined> => {
      const lines = items.map((i): DialogLine => ({ label: i.label, ...(i.description !== undefined ? { description: i.description } : {}), ...(i.detail !== undefined ? { detail: i.detail } : {}), ...(i.separator === true || i.value === undefined ? { separator: true as const } : i.selected === true ? { selected: true as const } : {}) }));
      const at = await this.ask({ kind: "choose", size: items.length }, (id): Open => ({ type: "dialog.open", id, kind: "choose", title, note, items: lines, ...(button !== undefined ? { button } : {}) }), () => this.d.native.choose(title, note, items).then((v) => items.findIndex((i) => i.value !== undefined && i.value === v)));
      return typeof at === "number" ? items[at]?.value : undefined;
    },
    reveal: async (title, note, copies) => {
      await this.ask({ kind: "reveal", size: copies.length, copy: async (i) => { await this.d.copy(copies[i]!.text); } }, (id): Open => ({ type: "dialog.open", id, kind: "reveal", title, note, items: copies }), () => this.d.native.reveal(title, note, copies).then(() => undefined));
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
        const message = open(id);
        const kept = this.d.keepText === true && (message.kind === "fields" || (message.kind === "input" && !message.password)) ? { ...message, keep: true as const } : undefined;
        this.pending.set(id, { ...p, settle: resolve, ...(p.kind === "reveal" ? { fallback: native } : {}), ...(kept ? { kept } : {}) });
        this.d.post(kept ?? message);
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
      case "dialog.edit":
        if (p.kept?.kind === "input" && m.field === undefined && m.value.length <= p.size) p.kept = { ...p.kept, value: m.value };
        else if (p.kept?.kind === "fields" && m.field !== undefined && m.field < p.size && m.value.length <= DIALOG_INPUT_LIMIT) p.kept = { ...p.kept, fields: p.kept.fields.map((f, at) => (at === m.field ? { ...f, value: m.value } : f)) };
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
      case "dialog.fields": {
        if (p.kind !== "fields") return;
        if (m.values === null) { this.finish(m.id, undefined); return; }
        if (m.values.length !== p.size) return;
        const problem = p.validateAll?.(m.values);
        if (problem !== undefined) { this.d.post({ type: "dialog.invalid", id: m.id, text: problem.slice(0, 300) }); return; }
        this.finish(m.id, m.values);
        return;
      }
      case "dialog.pick":
        if (p.kind === "choose" && (m.index === null || m.index < p.size)) this.finish(m.id, m.index ?? undefined);
        else if (p.kind === "reveal" && m.index === null) this.finish(m.id, undefined);
        return;
      case "dialog.copy":
        if (p.kind === "reveal" && p.copy && m.index < p.size) {
          const told = (ok: boolean): void => { if (this.pending.has(m.id)) this.d.post({ type: "dialog.copied", id: m.id, index: m.index, ok }); };
          void p.copy(m.index).then(() => told(true), () => told(false));
        }
        return;
    }
  }

  /** The page is gone: everything open or waiting is refused (a confirmation is a No, the rest is cancelled). */
  closeAll(): void {
    this.refuse(false);
  }

  /** The page was hidden: the same, except that ordinary text being typed stays open (secrets never do). */
  hide(): void {
    this.refuse(true);
  }

  /** The page (re)loaded: what survived is shown again, with the text typed so far. */
  resume(): void {
    this.hide();
    for (const p of this.pending.values()) if (p.kept) this.d.post(p.kept);
  }

  private refuse(keepText: boolean): void {
    this.epoch++;
    for (const [id, p] of [...this.pending]) {
      if (keepText && p.kept) continue;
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
