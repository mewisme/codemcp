// The in-memory table of live kernels and the counting rules around it. It runs nothing: the manager starts, queues and stops.
import { ProtocolError } from "@codemcp/protocol";
import type { Owner, SessionRef } from "./sessions.js";
import { lineageKey, ownerKey, sessionKey } from "./sessions.js";
import type { Termination } from "../proctree.js";
import type { EvalCellResult, EvalRuntime, KernelHandle } from "./types.js";

export type KernelState = "starting" | "ready" | "running" | "interrupting" | "dead" | "disposing";

export interface ActiveCell {
  id: string;
  /** The call (operation) that asked for the cell. */
  operationId: string;
  title: string | undefined;
  language: string;
  startedAt: number;
  abort: AbortController;
  /** Why the cell was asked to stop, when it was. */
  stopReason: "interrupted" | "timeout" | "call" | "dispose" | "reset" | undefined;
  /** Resolves when the cell's execution is over (including the kill after a stop). */
  settled: Promise<void>;
  /** Ends the wait for the backend with this result (the kernel was killed or went away; the backend never answered). */
  force: (r: EvalCellResult) => void;
  /** What the kill of the kernel's process tree left behind, when a stop had to escalate to it. */
  termination: Termination | undefined;
  /** The kernel was killed under the cell (the grace period ran out). */
  killed: boolean;
  /** The kill of the kernel while this cell ran, until it is finished. */
  killing: Promise<Termination | undefined> | undefined;
  /** A stop was requested and its escalation timer has been armed. */
  escalating: boolean;
}

/** The cell whose turn has come but that does not run yet: every run slot is taken, or its kernel is still starting. */
export interface Turn {
  /** Ends the waiting. */
  abort: AbortController;
  /** Its owner asked it to stop: the cell must never run. */
  stopped: boolean;
  /** Resolves when the turn is over. */
  settled: Promise<void>;
}

export interface Kernel {
  /** Opaque name shown to callers and operations; never an authority. */
  id: string;
  owner: Owner;
  runtime: EvalRuntime;
  session: SessionRef;
  key: string;
  persistent: boolean;
  state: KernelState;
  handle: KernelHandle | undefined;
  starting: Promise<KernelHandle> | undefined;
  /** The cell the kernel is running, if any. */
  current: ActiveCell | undefined;
  /** The cell that is about to run; undefined once it is {@link current}. */
  turn: Turn | undefined;
  /** Cells waiting for their turn (not counting the running one). */
  queued: number;
  /** Tail of the FIFO turn chain. */
  tail: Promise<void>;
  /** Bumped by a reset: cells queued before it do not run against the new globals. */
  epoch: number;
  cwd: string;
  dir: string;
  createdAt: number;
  lastUsed: number;
  cells: number;
  /** Aborts a start in progress and everything bound to the kernel's life. */
  life: AbortController;
  /** The operation that created the kernel. */
  parentId: string;
  disposing: Promise<unknown> | undefined;
}

export interface Caps {
  maxKernelsPerOwner: number;
  maxKernelsTotal: number;
  maxQueuedPerKernel: number;
}

/** Live kernels keyed by (owner, root, runtime, session). Lookups take an owner and can only ever find that owner's kernels. */
export class KernelRegistry {
  private readonly byKey = new Map<string, Kernel>();
  private readonly byId = new Map<string, Kernel>();

  constructor(readonly caps: Caps) {}

  find(owner: Owner, ref: SessionRef): Kernel | undefined {
    return this.byKey.get(sessionKey(owner, ref));
  }

  /** Any owner: for the trusted operations UI only. */
  findAny(id: string): Kernel | undefined {
    return this.byId.get(id);
  }

  add(k: Kernel): void {
    this.byKey.set(k.key, k);
    this.byId.set(k.id, k);
  }

  remove(k: Kernel): void {
    if (this.byKey.get(k.key) === k) this.byKey.delete(k.key);
    this.byId.delete(k.id);
  }

  /** The kernels of one owner (never anyone else's). */
  listOwned(owner: Owner): Kernel[] {
    const ok = ownerKey(owner);
    return [...this.byId.values()].filter((k) => ownerKey(k.owner) === ok);
  }

  all(): Kernel[] {
    return [...this.byId.values()];
  }

  /** Kernels of the same principal (and subagent) in the same workspace activation, whatever the attempt. */
  lineage(owner: Owner): Kernel[] {
    const lk = lineageKey(owner);
    return [...this.byId.values()].filter((k) => lineageKey(k.owner) === lk);
  }

  get size(): number {
    return this.byId.size;
  }

  /**
   * Whether a new kernel of `owner` fits. Returns the idle kernel to stop first when a cap is reached (the owner's own least
   * recently used one; for the global cap, another owner's only when this one has none idle), or throws when every kernel is busy.
   */
  room(owner: Owner): Kernel | undefined {
    const idle = (ks: Kernel[]): Kernel | undefined => ks.filter((k) => k.current === undefined && k.turn === undefined && k.queued === 0 && k.state !== "starting" && k.state !== "disposing").sort((a, b) => a.lastUsed - b.lastUsed)[0];
    const own = this.listOwned(owner).filter((k) => k.state !== "disposing");
    if (own.length >= this.caps.maxKernelsPerOwner) {
      const victim = idle(own);
      if (victim) return victim;
      throw new ProtocolError("RateLimited", `at most ${this.caps.maxKernelsPerOwner} kernels per caller; every one of yours is busy (stop one with execute_reset or wait)`);
    }
    if (this.live() >= this.caps.maxKernelsTotal) {
      const victim = idle(own) ?? idle(this.all());
      if (victim) return victim;
      throw new ProtocolError("RateLimited", "the editor is running its limit of eval kernels, shared by all callers, and all are busy; try again shortly");
    }
    return undefined;
  }

  /** Kernels that count against the cap (one being disposed has already let go of its process). */
  live(): number {
    let n = 0;
    for (const k of this.byId.values()) if (k.state !== "disposing") n++;
    return n;
  }
}

/** A counting semaphore with FIFO waiters, so a cap on concurrent cells delays cells instead of failing them. */
export class RunSlots {
  private used = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(readonly max: number) {}

  get active(): number {
    return this.used;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  /** Waits for a slot; rejects with the signal's reason when aborted first. Returns the release function. */
  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new ProtocolError("Cancelled", "cancelled while waiting for a free run slot"));
    const release = (): void => {
      this.used--;
      this.waiters.shift()?.();
    };
    if (this.used < this.max) {
      this.used++;
      return Promise.resolve(release);
    }
    return new Promise<() => void>((resolve, reject) => {
      const grant = (): void => {
        signal.removeEventListener("abort", onAbort);
        this.used++;
        resolve(release);
      };
      const onAbort = (): void => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new ProtocolError("Cancelled", "cancelled while waiting for a free run slot"));
      };
      this.waiters.push(grant);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
