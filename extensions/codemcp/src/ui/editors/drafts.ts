// Drafts of the form editors, in the Extension Host's memory only: nothing is written to disk, so a window reload loses them.
// A draft of a closed tab lives for half an hour. Records hold only what an adapter's strict decoder accepted.
import type { EditorKind, EditorTarget } from "./protocol.js";

export const DRAFT_TTL_MS = 30 * 60_000;
export const MAX_DRAFTS = 32;

export interface DraftRecord {
  readonly id: string;
  readonly kind: EditorKind;
  target: EditorTarget;
  identity: string;
  title: string;
  /** Undefined until the editor loaded once. */
  draft?: unknown;
  /** The revision of the saved values the draft was started from. */
  revision?: string;
  /** The last page draft sequence accepted. */
  seq: number;
  /** The draft differs from the saved values. */
  pending: boolean;
  /** Set while no tab shows it. */
  closedAt?: number;
  /** The draft that opened this editor and waits for what it creates. */
  origin?: string;
}

export class DraftStore {
  private readonly records = new Map<string, DraftRecord>();

  constructor(private readonly now: () => number = Date.now, private readonly changed: () => void = () => undefined) {}

  add(record: DraftRecord): void {
    this.sweep();
    // Over the bound the longest-closed one goes first; open tabs are never dropped.
    while (this.records.size >= MAX_DRAFTS) {
      const oldest = [...this.records.values()].filter((r) => r.closedAt !== undefined).sort((a, b) => (a.closedAt as number) - (b.closedAt as number))[0];
      if (!oldest) break;
      this.records.delete(oldest.id);
    }
    this.records.set(record.id, record);
  }

  /** Without sweeping: safe to ask from the change notification. */
  has(id: string): boolean {
    return this.records.has(id);
  }

  get(id: string): DraftRecord | undefined {
    this.sweep();
    return this.records.get(id);
  }

  list(): DraftRecord[] {
    this.sweep();
    return [...this.records.values()];
  }

  remove(id: string): void {
    if (this.records.delete(id)) this.changed();
  }

  removeWhere(predicate: (r: DraftRecord) => boolean): DraftRecord[] {
    const gone = [...this.records.values()].filter(predicate);
    for (const r of gone) this.records.delete(r.id);
    if (gone.length > 0) this.changed();
    return gone;
  }

  /** Pages list pending drafts only, so they redraw when this flips. */
  setPending(record: DraftRecord, pending: boolean): void {
    if (record.pending === pending) return;
    record.pending = pending;
    if (this.records.get(record.id) === record) this.changed();
  }

  /** The tab of `id` opened (expiry stops) or closed (expiry starts). A clean draft has nothing to keep once closed. */
  setOpen(id: string, open: boolean): void {
    const r = this.records.get(id);
    if (!r) return;
    if (open) delete r.closedAt;
    else if (r.pending) r.closedAt = this.now();
    else this.records.delete(id);
    this.changed();
  }

  /** When the next closed draft expires, so the pages listing drafts can be redrawn then. */
  nextExpiry(): number | undefined {
    const at = [...this.records.values()].flatMap((r) => (r.closedAt === undefined ? [] : [r.closedAt + DRAFT_TTL_MS]));
    return at.length > 0 ? Math.min(...at) : undefined;
  }

  sweep(): void {
    const limit = this.now() - DRAFT_TTL_MS;
    let dropped = false;
    for (const r of this.records.values()) if (r.closedAt !== undefined && r.closedAt <= limit) { this.records.delete(r.id); dropped = true; }
    if (dropped) this.changed();
  }
}
