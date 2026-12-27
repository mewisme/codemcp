// The rules of the page's dialogs, free of React and the DOM so they can be tested: a question is answered at most once, a
// click outside never decides, Escape is a refusal, choosing a row is not applying it, and focus goes back to what opened it.
import type { DialogAnswer, DialogLine } from "./dialog-types.js";

/** What closed, or tried to close, a dialog. */
export type CloseCause = "cancel" | "escape" | "outside";

export interface DialogReply {
  /** The explicit affirmative of a confirmation. */
  accept(): void;
  /** Applies a chosen line (the only way a choice reaches the host). */
  apply(index: number): void;
  /** Cancel, Escape or Close answer "no"; a click outside decides nothing. */
  close(cause: CloseCause): void;
}

export function dialogReply(id: string, kind: "confirm" | "choose" | "input" | "fields" | "reveal", send: (m: DialogAnswer) => void, dismiss: (id: string) => void): DialogReply {
  let answered = false;
  const once = (m: DialogAnswer): void => {
    if (answered) return;
    answered = true;
    send(m);
    dismiss(id);
  };
  return {
    accept: () => { if (kind === "confirm") once({ type: "dialog.confirm", id, accepted: true }); },
    apply: (index) => { if (kind === "choose") once({ type: "dialog.pick", id, index }); },
    close: (cause) => {
      if (cause === "outside") return;
      if (kind === "confirm") once({ type: "dialog.confirm", id, accepted: false });
      else if (kind === "input") once({ type: "dialog.input", id, value: null });
      else if (kind === "fields") once({ type: "dialog.fields", id, values: null });
      else once({ type: "dialog.pick", id, index: null });
    },
  };
}

/** The line a choice opens with: the current one, if the host marked it. Nothing is pre-selected otherwise. */
export function initialChoice(items: readonly DialogLine[]): number | undefined {
  const i = items.findIndex((l) => l.separator !== true && l.selected === true);
  return i < 0 ? undefined : i;
}

/** The line Apply would send: the selection, as long as it is still among the shown rows. */
export function applicable(selected: number | undefined, shown: readonly { index: number }[]): number | undefined {
  return selected !== undefined && shown.some((r) => r.index === selected) ? selected : undefined;
}

export interface Focusable {
  readonly isConnected: boolean;
  focus(): void;
  closest(selector: string): unknown;
  readonly tagName: string;
}

const menuTrigger = (id: string | null): Focusable | undefined =>
  id === null ? undefined : ((globalThis as { document?: { getElementById(id: string): Focusable | null } }).document?.getElementById(id) ?? undefined);

/** Remembers what had the focus before a dialog took it, across a chain of dialogs, and gives it back. */
export class OpenerFocus {
  private opener: Focusable | undefined;

  /** Call as a dialog appears. Focus that sits in another dialog, or nowhere, keeps the earlier opener. */
  remember(active: Focusable | null): void {
    if (!active || active.tagName === "BODY" || active.closest('[role="dialog"], [role="alertdialog"]') !== null) return;
    // A menu item is gone once its menu closes: the button that opened the menu is what gets the focus back.
    const menu = active.closest('[role="menu"]') as { getAttribute(name: string): string | null } | null;
    this.opener = menu === null ? active : (menuTrigger(menu.getAttribute("aria-labelledby")) ?? this.opener);
  }

  /** `true` when the focus was given back. */
  restore(): boolean {
    if (!this.opener?.isConnected) return false;
    this.opener.focus();
    return true;
  }
}

/** A diff line as the host writes it: kept, removed, added, or cut. */
const DIFF_LINE = /^(?:[-+ ] |…$)/;

export interface DetailBlock { kind: "lines" | "diff"; lines: string[] }

/**
 * How a dialog's text is drawn. A paragraph that is a diff keeps every line as written (indentation means something there);
 * other text reads as one line per sentence, a list item whole.
 */
export function detailBlocks(text: string): DetailBlock[] {
  return text.split("\n\n").flatMap((block): DetailBlock[] => {
    const raw = block.split("\n");
    if (raw.every((l) => DIFF_LINE.test(l)) && raw.some((l) => l.startsWith("+ ") || l.startsWith("- "))) return [{ kind: "diff", lines: raw }];
    const lines = raw.flatMap((l) => (l.startsWith("•") ? [l] : l.split(/(?<=[.!?])\s+/))).map((s) => s.trim()).filter((s) => s !== "");
    return lines.length > 0 ? [{ kind: "lines", lines }] : [];
  });
}
