// A page for tests that press, type and look at the focus. The test file opts in with `// @vitest-environment happy-dom` in its
// first line and imports this module before any page module: the bridge takes the host's API once, when it is loaded.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

/** Everything the page sent to the host, oldest first. */
export const posted: unknown[] = [];
let stored: unknown;
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  acquireVsCodeApi: () => ({ postMessage: (m: unknown) => { posted.push(m); }, getState: () => stored, setState: (s: unknown) => { stored = s; } }),
});

const roots: { root: Root; at: HTMLElement }[] = [];

export interface Mounted { at: HTMLElement; redraw(node: ReactNode): Promise<void> }

/** Draws `node` into `#app` and runs its effects. */
export async function mount(node: ReactNode): Promise<Mounted> {
  const at = document.createElement("div");
  at.id = "app";
  document.body.append(at);
  const root = createRoot(at);
  roots.push({ root, at });
  const redraw = (next: ReactNode): Promise<void> => act(async () => { root.render(next); });
  await redraw(node);
  return { at, redraw };
}

/** For `afterEach`: removes what was drawn and forgets what was sent. */
export async function cleanup(): Promise<void> {
  for (const { root, at } of roots.splice(0)) {
    await act(async () => { root.unmount(); });
    at.remove();
  }
  posted.length = 0;
}

/** Runs something that changes the page (a host message, a timer) and lets the page settle. */
export const settle = (change: () => void): Promise<void> => act(async () => { change(); });

/** The one element of the document that matches; menus and dialogs are drawn outside `#app`. */
export function find(selector: string): HTMLElement {
  const all = document.querySelectorAll<HTMLElement>(selector);
  if (all.length !== 1) throw new Error(`${all.length} elements match ${selector}`);
  return all[0]!;
}

/** A press as a person makes it: the pointer goes down and up, which menus listen for, and the click follows. */
export function click(selector: string): Promise<void> {
  return settle(() => {
    const el = find(selector);
    for (const type of ["pointerdown", "pointerup"]) el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    el.click();
  });
}

/** Replaces what an input holds, as typing does. */
export function type(selector: string, value: string): Promise<void> {
  return settle(() => {
    const el = find(selector) as HTMLInputElement | HTMLTextAreaElement;
    // React tracks the value through the element's own property; the prototype's setter is what a real edit goes through.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function key(selector: string, name: string): Promise<void> {
  return settle(() => { find(selector).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
}
