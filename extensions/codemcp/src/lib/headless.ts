// Small local replacements for the React utilities the vendored Dice UI table and faceted filter pull from `@base-ui/utils`.
// They keep the shipped Webview free of any Base UI package: Radix is the only headless system.
import * as React from "react";

export const NOOP = (): void => {};
export const EMPTY_ARRAY: never[] = [];

export const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));

/** `parent.contains(child)` that tolerates a null child (a blur with no related target). */
export const contains = (parent: Node | null | undefined, child: EventTarget | null | undefined): boolean =>
  parent != null && child instanceof Node && parent.contains(child);

export const useIsoLayoutEffect = typeof document === "undefined" ? React.useEffect : React.useLayoutEffect;

export function useTimeout(): { start(delay: number, fn: () => void): void; clear(): void } {
  const id = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = React.useCallback(() => {
    if (id.current !== undefined) clearTimeout(id.current);
    id.current = undefined;
  }, []);
  const start = React.useCallback((delay: number, fn: () => void) => {
    clear();
    id.current = setTimeout(() => { id.current = undefined; fn(); }, delay);
  }, [clear]);
  React.useEffect(() => clear, [clear]);
  return React.useMemo(() => ({ start, clear }), [start, clear]);
}

export function useMergedRefs<T>(...refs: (React.Ref<T> | undefined)[]): React.RefCallback<T> {
  return React.useCallback((node: T | null) => {
    for (const r of refs) {
      if (typeof r === "function") r(node);
      else if (r) (r as React.MutableRefObject<T | null>).current = node;
    }
  }, refs);
}

export function useControlled<T>({ controlled, default: initial }: { controlled: T | undefined; default: T; name?: string; state?: string }): [T, (next: T) => void] {
  const [inner, setInner] = React.useState<T>(initial);
  const isControlled = controlled !== undefined;
  const set = React.useCallback((next: T) => { if (!isControlled) setInner(next); }, [isControlled]);
  return [isControlled ? (controlled as T) : inner, set];
}

type Selector<S, A extends unknown[], R> = (state: S, ...args: A) => R;

/** A minimal external store: immutable state replaced on every change, a mutable context for callbacks. */
export class ReactStore<S extends object, C extends object, Sel extends Record<string, Selector<S, never[], unknown>>> {
  state: S;
  readonly context: C;
  readonly selectors: Sel;
  private readonly listeners = new Set<() => void>();
  constructor(state: S, context: C, selectors: Sel) { this.state = state; this.context = context; this.selectors = selectors; }
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = (): S => this.state;
  set<K extends keyof S>(key: K, value: S[K]): void { if (!Object.is(this.state[key], value)) this.update({ [key]: value } as unknown as Partial<S>); }
  update(patch: Partial<S>): void {
    let changed = false;
    for (const k of Object.keys(patch) as (keyof S)[]) if (!Object.is(this.state[k], patch[k])) changed = true;
    if (!changed) return;
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l();
  }
}

export function useStore<S extends object, R, A extends unknown[]>(store: { subscribe(fn: () => void): () => void; getSnapshot(): S }, selector: (state: S, ...args: A) => R, ...args: A): R {
  return React.useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot(), ...args), () => selector(store.getSnapshot(), ...args));
}
