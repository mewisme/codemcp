// Which release notes a person has not seen yet, and which of their actions are done. No `vscode` here.
import { compareVersions, type Release, type ReleaseAction } from "../releases.js";

const VERSION_KEY = "codemcp.whatsNew.lastVersion";
const UNSEEN_KEY = "codemcp.whatsNew.since";
const DONE_KEY = "codemcp.whatsNew.done";

export interface WhatsNewView {
  /** Newest first. The releases of the last update, or the newest one when there was none. */
  releases: Release[];
  /** `<version>/<action id>` the user marked as done. */
  done: string[];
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

export const actionRef = (version: string, action: ReleaseAction): string => `${version}/${action.id}`;

export class WhatsNew {
  private listeners = new Set<() => void>();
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
    return { releases: shown.length > 0 ? shown.reverse() : newest ? [newest] : [], done: this.d.store.get<string[]>(DONE_KEY) ?? [] };
  }

  /** The action `<version>/<id>` of a release on screen, or undefined. */
  find(ref: string): { release: Release; action: ReleaseAction } | undefined {
    for (const release of this.view().releases) {
      const action = release.actions.find((a) => actionRef(release.version, a) === ref);
      if (action) return { release, action };
    }
    return undefined;
  }

  async markDone(ref: string): Promise<void> {
    const done = this.d.store.get<string[]>(DONE_KEY) ?? [];
    if (done.includes(ref) || !this.find(ref)) return;
    await this.d.store.update(DONE_KEY, [...done, ref]);
    this.changed();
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
