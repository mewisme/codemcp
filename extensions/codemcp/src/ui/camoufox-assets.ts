// The Camoufox browser program: downloaded, verified and kept by this host's UI half, which is where the gateway (and so the browser it
// launches) lives. It has its own Asset Manager and its own storage directory, separate from the workspace half's Bun manager, so the two
// never share a lock or a cache and the workspace half's paths are untouched. This class adds what only the UI half knows: telling the gateway where
// the program is, and the facts and buttons of the Runtimes & Assets page. Free of `vscode`, so the rules can be tested.
import { CAMOUFOX, startBackgroundProvisioning, type AssetManager } from "../workspace/assets/index.js";
import { actOnAsset, assetFactOf, eligibilityOf, pendingFactsOf, type AssetAction } from "../workspace/runtimes-asset.js";
import type { AssetFact, PendingFact, RuntimeActResult } from "../workspace/runtimes-facts.js";
import type { Push } from "./own-settings.js";

export const CAMOUFOX_ASSET = CAMOUFOX.id;

export type CamoufoxManager = Pick<AssetManager, "status" | "installedPath" | "operations" | "ensure" | "reinstall" | "cleanup" | "cancel" | "onDidChange" | "dispose">;

export interface CamoufoxAssetsDeps {
  manager: CamoufoxManager;
  /** Which gateway this window is attached to (its process id as text), or undefined while it is not attached. A new value means the gateway restarted and forgot the path. */
  gatewayLink(): string | undefined;
  /**
   * Tells the attached gateway where the browser program is; `null` when the one it was told about is gone. Resolves with false when the
   * gateway keeps the program of another open editor.
   */
  configureGateway(executable: string | null, push: Push): Promise<boolean>;
  log(line: string): void;
}

/** The part of the page the UI half contributes: the Camoufox row and its running download. */
export interface LocalAssetFacts {
  assets: AssetFact[];
  pending: PendingFact[];
}

export class CamoufoxAssets {
  private readonly stop = new AbortController();
  private readonly subscription: { dispose(): void };
  /** The gateway link and executable the gateway was last told about; a change of either needs a new message. */
  private told: { link: string; executable: string | null } | undefined;
  /** The gateway uses a program this window announced: only then is its end announced too, another editor may have its own. */
  private announced = false;
  /** The install may have changed since the gateway was last told; set by every state change and button. */
  private changed = true;
  private busy = false;
  private again = false;

  constructor(private readonly d: CamoufoxAssetsDeps) {
    // What matters to the gateway is where an install ended (a new version, a program that vanished), never a progress tick:
    // every event of a running install carries progress, the final one (ready, failed, cancelled) does not.
    this.subscription = d.manager.onDidChange((e) => {
      if (e.id !== CAMOUFOX_ASSET || e.status.progress !== undefined) return;
      this.changed = true;
      void this.sync();
    });
  }

  /**
   * Tells the gateway about an existing install and, a moment later, installs the program in the background when automatic
   * downloads are allowed (the manager refuses otherwise; the page then offers an on-demand install).
   */
  start(delayMs = 3000): void {
    void this.sync();
    startBackgroundProvisioning(this.d.manager, { signal: this.stop.signal, ids: [CAMOUFOX_ASSET], delayMs });
  }

  owns(target: string): boolean {
    return target === CAMOUFOX_ASSET;
  }

  /** The page's Camoufox row, from the manager's live state. */
  async facts(): Promise<LocalAssetFacts> {
    const s = await this.d.manager.status(CAMOUFOX_ASSET);
    return { assets: [assetFactOf(s, eligibilityOf(s, false))], pending: pendingOf(this.d.manager) };
  }

  /** One page button. The manager re-checks everything; the gateway is told afterwards if the active install changed. */
  async act(action: AssetAction, target: string): Promise<RuntimeActResult> {
    const r = await actOnAsset(this.d.manager, action, target, false);
    this.changed = true;
    void this.sync();
    return r;
  }

  /**
   * Makes the gateway's idea of the browser program match the installed one: the path of the active install, or `null` when the one
   * announced earlier is gone. Calls overlap safely: one push runs at a time and a call that arrives meanwhile makes it look again.
   */
  async sync(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.again = false;
        await this.push();
      } while (this.again);
    } finally {
      this.busy = false;
    }
  }

  private async push(): Promise<void> {
    if (this.stop.signal.aborted) return;
    const link = this.d.gatewayLink();
    if (link === undefined) {
      this.told = undefined;
      return;
    }
    if (this.told !== undefined && this.told.link === link && !this.changed) return;
    this.changed = false;
    const executable = await this.installed();
    if (this.stop.signal.aborted) return;
    if (this.told !== undefined && this.told.link === link && this.told.executable === executable) return;
    if (executable === null && !this.announced) {
      this.told = { link, executable };
      return;
    }
    try {
      const attach = this.told === undefined || this.told.link !== link;
      this.announced = (await this.d.configureGateway(executable, attach ? "attach" : "change")) && executable !== null;
      this.told = { link, executable };
    } catch (e) {
      this.told = undefined;
      this.changed = true;
      this.d.log(`the browser program was not announced to the gateway: ${e instanceof Error ? e.message : "request failed"}`);
    }
  }

  /** The executable of the active install, or null: the manager's own read-only answer, so asking never starts or changes anything. */
  private async installed(): Promise<string | null> {
    return (await this.d.manager.installedPath(CAMOUFOX_ASSET)) ?? null;
  }

  dispose(): void {
    this.stop.abort();
    this.subscription.dispose();
    this.d.manager.dispose();
  }
}

const pendingOf = (m: Pick<AssetManager, "operations">): PendingFact[] => pendingFactsOf(m.operations());
