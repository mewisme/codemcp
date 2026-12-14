// The live pairing code, held apart from every shared snapshot. It exists in memory only while the Pairing section is on
// screen (or a command just created it), is dropped when the last viewer goes away, when it expires, when the gateway link
// drops and when the gateway no longer reports it (consumed, cancelled or replaced), and is never written anywhere. Free of
// `vscode`.
import { telegramError, type PairingView, type TelegramClient } from "./telegram.js";

export interface PairingFeedDeps {
  client: Pick<TelegramClient, "pairingCurrent">;
  attached(): boolean;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  /** The code appeared, changed or was dropped: redraw what shows it. */
  changed(): void;
  log(line: string): void;
}

/** How often a watched code is checked against the gateway (consumed or replaced elsewhere). */
export const PAIRING_POLL_MS = 2000;

export class PairingFeed {
  private view: PairingView | undefined;
  private holds = 0;
  private poll: unknown;
  private expiry: unknown;
  private ticket = 0;

  constructor(private readonly d: PairingFeedDeps) {}

  /** The live code, or undefined when there is none, it has expired, or nothing is showing it. */
  current(): PairingView | undefined {
    const v = this.view;
    return v !== undefined && this.d.now() < v.expiresAtMs ? v : undefined;
  }

  /** Something that shows the code is visible. Disposing the last hold drops the code. */
  watch(): { dispose(): void } {
    this.holds += 1;
    void this.refresh();
    this.arm();
    let done = false;
    return {
      dispose: () => {
        if (done) return;
        done = true;
        this.holds -= 1;
        if (this.holds === 0) { this.disarm(); this.drop(); }
      },
    };
  }

  /** A command just created or replaced the code. Kept only while something shows it. */
  set(view: PairingView | undefined): void {
    this.ticket += 1;
    if (view === undefined || this.holds === 0) { this.drop(); return; }
    this.view = view;
    this.armExpiry(view);
    this.d.changed();
  }

  /** The gateway link went away: it forgot the session as far as this window can tell. */
  linkDown(): void {
    this.ticket += 1;
    this.drop();
  }

  private drop(): void {
    this.d.clearTimeout(this.expiry);
    this.expiry = undefined;
    if (this.view === undefined) return;
    this.view = undefined;
    this.d.changed();
  }

  private armExpiry(v: PairingView): void {
    this.d.clearTimeout(this.expiry);
    this.expiry = this.d.setTimeout(() => { this.expiry = undefined; this.ticket += 1; this.drop(); }, Math.max(0, v.expiresAtMs - this.d.now()));
  }

  private arm(): void {
    if (this.poll !== undefined || this.holds === 0) return;
    this.poll = this.d.setTimeout(() => {
      this.poll = undefined;
      void this.refresh().finally(() => this.arm());
    }, PAIRING_POLL_MS);
  }

  private disarm(): void {
    this.d.clearTimeout(this.poll);
    this.poll = undefined;
  }

  /** Asks the gateway what the live session is now (the code is returned only to this trusted window). */
  async refresh(): Promise<void> {
    if (this.holds === 0 || !this.d.attached()) { if (!this.d.attached()) this.linkDown(); return; }
    const t = ++this.ticket;
    let next: PairingView | null;
    try {
      next = await this.d.client.pairingCurrent();
    } catch (e) {
      this.d.log(`telegram pairing: could not read the live code (${telegramError(e)})`);
      return;
    }
    if (t !== this.ticket || this.holds === 0) return;
    if (next === null) { this.drop(); return; }
    const same = this.view !== undefined && this.view.sessionId === next.sessionId && this.view.code === next.code && this.view.pending === next.pending;
    this.view = next;
    this.armExpiry(next);
    if (!same) this.d.changed();
  }
}
