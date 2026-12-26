// Which release notes a person has not seen yet, and which of their actions are done. No `vscode` here.
import { compareVersions, type Release, type ReleaseAction } from "../releases.js";

const VERSION_KEY = "codemcp.whatsNew.lastVersion";
const UNSEEN_KEY = "codemcp.whatsNew.since";
const DONE_KEY = "codemcp.whatsNew.done";

export interface WhatsNewView {
  /** Newest first. The releases of the last update, or the newest one when there was none. */
  releases: Release[];
  /** `<version>/<action id>` the user marked as done, as far as it is stored. */
  done: string[];
  /** Keys being stored right now; they keep their old state until the write succeeds. */
  pending: string[];
  /** Keys whose last write failed; they keep their old state and can be tried again. */
  failed: string[];
}

export interface WhatsNewStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface WhatsNewDeps {
  store: WhatsNewStore;
  /** The running extension version. */
  version: string;
  /** Whether the extension had stored files before this activation: tells an upgrade from a version that kept no key. */
  hadStorage: boolean;
  releases: readonly Release[];
}

/** The stored key of an action. */
export const actionRef = (version: string, action: ReleaseAction): string => `${version}/${action.id}`;
/** The id a page button carries: the stored key's `/` is not a valid page target. */
export const actionWire = (version: string, action: ReleaseAction): string => `${version}:${action.id}`;
/** The only shape `release.*` targets may have (`parseRelease` limits versions and action ids to it). */
export const ACTION_WIRE = /^\d{1,6}\.\d{1,6}\.\d{1,6}:[a-z0-9-]{1,40}$/;

export class WhatsNew {
  private listeners = new Set<() => void>();
  /** Keys with a write in flight or failed, each with the state the user still sees (`true`: done). */
  private readonly pending = new Map<string, boolean>();
  private readonly failed = new Map<string, boolean>();
  /** Writes run one at a time, so two clicks never drop each other's key. */
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly d: WhatsNewDeps) {}

  /**
   * Records the running version and says whether to tell the user about an update. The version is written before anything is
   * shown, so a second window does not announce it again. A fresh install and a downgrade say nothing.
   */
  async start(): Promise<boolean> {
    const last = this.d.store.get<string>(VERSION_KEY);
    if (last === this.d.version) return false;
    await this.d.store.update(VERSION_KEY, this.d.version);
    if (last === undefined && !this.d.hadStorage) return false;
    if (last !== undefined && compareVersions(this.d.version, last) < 0) return false;
    // Without a key only the running release is known to be new.
    await this.d.store.update(UNSEEN_KEY, last ?? null);
    this.changed();
    return this.between(last).length > 0;
  }

  view(): WhatsNewView {
    const since = this.d.store.get<string | null>(UNSEEN_KEY);
    const shown = this.between(since ?? undefined);
    const newest = [...this.d.releases].reverse().find((r) => compareVersions(r.version, this.d.version) <= 0);
    return { releases: shown.length > 0 ? shown.reverse() : newest ? [newest] : [], done: this.done(), pending: [...this.pending.keys()], failed: [...this.failed.keys()] };
  }

  /** The action with this wire id (`actionWire`) of a release on screen, or undefined. */
  find(wire: string): { release: Release; action: ReleaseAction } | undefined {
    for (const release of this.view().releases) {
      const action = release.actions.find((a) => actionWire(release.version, a) === wire);
      if (action) return { release, action };
    }
    return undefined;
  }

  markDone(wire: string): Promise<void> {
    return this.setDone(wire, true);
  }

  undoDone(wire: string): Promise<void> {
    return this.setDone(wire, false);
  }

  private async setDone(wire: string, done: boolean): Promise<void> {
    const found = this.find(wire);
    if (!found) return;
    const key = actionRef(found.release.version, found.action);
    const shown = this.done().includes(key);
    // A second click while the first is being stored, or one that asks for what is already true.
    if (this.pending.has(key) || shown === done) return;
    this.failed.delete(key);
    this.pending.set(key, shown);
    this.changed();
    const write = this.writes.then(async () => {
      // The editor's memento can show a value whose write failed, so keys not yet settled keep what the user sees.
      const next = new Set(this.done(key));
      if (done) next.add(key);
      else next.delete(key);
      await this.d.store.update(DONE_KEY, [...next]);
    });
    this.writes = write.catch(() => undefined);
    try {
      await write;
    } catch (e) {
      this.failed.set(key, shown);
      throw e;
    } finally {
      this.pending.delete(key);
      this.changed();
    }
  }

  /** The done keys as the user sees them; `settling` is the key being written now, which is left out of the overrides. */
  private done(settling?: string): string[] {
    const keys = new Set(this.d.store.get<string[]>(DONE_KEY) ?? []);
    for (const unsettled of [this.failed, this.pending]) {
      for (const [key, was] of unsettled) {
        if (key === settling) continue;
        if (was) keys.add(key);
        else keys.delete(key);
      }
    }
    return [...keys];
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  /** Releases newer than `since` up to the running one, oldest first; without `since`, only the running one. */
  private between(since: string | undefined): Release[] {
    return this.d.releases.filter((r) => compareVersions(r.version, this.d.version) <= 0 && (since === undefined ? r.version === this.d.version : compareVersions(r.version, since) > 0));
  }
}
