import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { victimFor } from "./evict.js";
import type { ToolResult } from "./files.js";

/**
 * Output artifacts: the complete (masked) output of a long command, test run or process, kept in a private directory so
 * that a result can stay small and the rest can be read page by page.
 *
 * What is stored is exactly what the live output path produced: secrets were already masked by the stream masker, which
 * also covers a secret split across chunks. A page is never masked again from raw data because raw data is never kept.
 * Nothing is stored for output that fits inline. An artifact id is unguessable but is only a name: every read checks the
 * principal, the subagent run (when there is one) and the workspace activation, and every unknown, foreign, expired or stale id answers identically.
 */

/** Output up to this many bytes is returned inline and never creates a file. */
export const INLINE_BYTES = 256 * 1024;
const DEFAULTS = { ttlMs: 60 * 60_000, maxArtifacts: 50, maxArtifactBytes: 8 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxPendingBytes: 16 * 1024 * 1024, sweepMs: 60_000 };
export const MAX_PAGE_BYTES = 64 * 1024;
/** Leftover directories of other (crashed) hosts are removed only when this old; a live window keeps its own fresh. */
const STALE_DIR_MS = 24 * 60 * 60_000;
/** A failed deletion is retried by this many later sweeps before it is given up (the host's directory is removed with the host anyway). */
const DELETE_ATTEMPTS = 6;

export type ArtifactState = "writing" | "ready" | "failed";

export interface ArtifactInfo {
  id: string;
  kind: string;
  state: ArtifactState;
  /** Bytes stored (UTF-8). */
  bytes: number;
  /** The writer finished; nothing more will be appended. */
  complete: boolean;
  /** Output beyond the per-artifact limit was dropped (the stored part is a prefix). */
  capped: boolean;
  droppedBytes: number;
  contentType: "text/plain; charset=utf-8";
  masked: true;
  createdAt: number;
  expiresInMs: number;
  /** Why the artifact is unavailable or incomplete, when it is. */
  note?: string;
}

interface Entry {
  id: string;
  caller: string;
  generation: number;
  operationId: string;
  agentId: string | undefined;
  kind: string;
  file: string;
  state: ArtifactState;
  /** Bytes flushed to the file (what a reader may see). */
  flushed: number;
  complete: boolean;
  capped: boolean;
  dropped: number;
  createdAt: number;
  note: string | undefined;
  /** Dropped while a writer still holds the file: the writer deletes it when it finishes. */
  removed: boolean;
  /** Bytes this entry has reserved from the store's budget and not yet given back (written bytes stay held until the entry is removed). */
  held: number;
}

export interface ArtifactOptions {
  now?: () => number;
  ttlMs?: number;
  maxArtifacts?: number;
  maxArtifactBytes?: number;
  maxTotalBytes?: number;
  inlineBytes?: number;
  /** How often the sweep runs; 0 turns the timer off. */
  sweepMs?: number;
}

/** Appends masked output; spills to a file once the output no longer fits inline. Never throws into the caller's run. */
export class ArtifactWriter {
  private buffered: string[] = [];
  private bufferedBytes = 0;
  private total = 0;
  private entry: Entry | undefined;
  private handle: FileHandle | undefined;
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private ended = false;
  /** Accepted output waiting for the file: written in as few, large writes as the disk allows. */
  private batch: Buffer[] = [];
  private flushing = false;
  /** The disk fell too far behind: nothing more is accepted, so what is stored stays a contiguous prefix of the output. */
  private shed = false;

  /** `inlineBytes` overrides the store's window: output beyond it is stored instead of kept inline. */
  constructor(private readonly store: ArtifactStore, private readonly env: ExecutionEnvelope, private readonly kind: string, private readonly inlineBytes: number = store.inlineBytes) {}

  write(chunk: string): void {
    if (this.ended || chunk.length === 0) return;
    const n = Buffer.byteLength(chunk);
    this.total += n;
    if (this.entry === undefined) {
      this.buffered.push(chunk);
      this.bufferedBytes += n;
      if (this.bufferedBytes > this.inlineBytes) this.spill();
      return;
    }
    this.append(chunk, n);
  }

  private spill(): void {
    const e = this.store.create(this.env, this.kind);
    this.entry = e;
    if (e.state === "failed") {
      // Nothing will be stored: say how much was lost instead of leaving the counters at zero.
      e.dropped += this.bufferedBytes;
      e.capped = true;
      this.buffered = [];
      this.bufferedBytes = 0;
      return;
    }
    const first = this.buffered.join("");
    const bytes = this.bufferedBytes;
    this.buffered = [];
    this.bufferedBytes = 0;
    this.chain = open(e.file, "wx", 0o600).then(
      (h) => {
        this.handle = h;
      },
      (err: unknown) => this.fail(e, err),
    );
    this.append(first, bytes);
  }

  private append(chunk: string, n: number): void {
    const e = this.entry!;
    if (e.removed) return;
    if (e.state === "failed") {
      e.capped = true;
      e.dropped += n;
      return;
    }
    if (this.shed) {
      e.capped = true;
      e.dropped += n;
      return;
    }
    const room = this.store.maxArtifactBytes - (e.flushed + this.pending);
    if (room <= 0) {
      e.capped = true;
      e.dropped += n;
      return;
    }
    let data = Buffer.from(chunk, "utf8");
    if (data.length > room) {
      let cut = room;
      while (cut > 0 && (data[cut]! & 0xc0) === 0x80) cut--; // never split a character
      e.dropped += data.length - cut;
      e.capped = true;
      data = data.subarray(0, cut);
    }
    if (data.length === 0) return;
    if (this.pending + data.length > Math.min(this.store.maxArtifactBytes, DEFAULTS.maxPendingBytes)) {
      // A producer faster than the disk must not grow memory without bound, and must not leave a hole: the stored output ends here,
      // is marked cut and counts what was dropped. The result says so; the artifact stays readable.
      this.shed = true;
      e.capped = true;
      e.dropped += data.length;
      return;
    }
    if (!this.store.reserve(e, data.length)) {
      this.fail(e, new Error("storage budget exhausted"));
      e.capped = true;
      e.dropped += data.length;
      return;
    }
    this.pending += data.length;
    this.batch.push(data);
    if (!this.flushing) {
      this.flushing = true;
      this.chain = this.chain.then(() => this.flush(e));
    }
  }

  /** Writes what has been accepted, a whole batch at a time, until nothing is waiting. */
  private async flush(e: Entry): Promise<void> {
    try {
      while (this.batch.length > 0) {
        const bytes = this.batch.length === 1 ? this.batch[0]! : Buffer.concat(this.batch);
        this.batch = [];
        let done = 0;
        try {
          if (e.state !== "failed" && this.handle !== undefined) {
            // A write may be partial: only what reached the file counts as stored.
            while (done < bytes.length) {
              const { bytesWritten } = await this.handle.write(bytes, done, bytes.length - done);
              if (bytesWritten <= 0) throw new Error("short write");
              done += bytesWritten;
              e.flushed += bytesWritten;
            }
          }
        } catch (err) {
          this.fail(e, err);
        } finally {
          // A write that stopped inside a character leaves that partial character out of the readable part: the stored text
          // always ends on a character boundary, and everything after it is counted as dropped.
          let kept = done;
          while (kept > 0 && kept < bytes.length && (bytes[kept]! & 0xc0) === 0x80) kept--;
          e.flushed -= done - kept;
          if (kept < bytes.length) {
            e.capped = true;
            e.dropped += bytes.length - kept;
          }
          this.store.release(e, bytes.length - kept); // what never reached the file frees its share of the budget
          this.pending -= bytes.length;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private fail(e: Entry, err: unknown): void {
    e.state = "failed";
    e.note = err instanceof Error && /storage budget/.test(err.message) ? "the artifact storage budget is exhausted" : "the output could not be stored";
  }

  /** Finishes the file. Resolves when everything accepted so far is readable; the run's own result never depends on it. */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.entry === undefined) return; // fit inline: nothing was stored
    await this.chain.catch(() => undefined);
    await this.handle?.close().catch(() => undefined);
    this.handle = undefined;
    const e = this.entry;
    if (e.removed && e.file !== "") await rm(e.file, { force: true }).catch(() => undefined);
    e.complete = true;
    if (e.state === "writing") e.state = "ready";
  }

  /** What a result says about the stored output; undefined while everything still fits inline. */
  describe(): ArtifactInfo | undefined {
    return this.entry === undefined ? undefined : this.store.info(this.entry);
  }

  /** Output was larger than the inline window but no artifact could be made. */
  get unavailable(): boolean {
    return this.entry?.state === "failed";
  }
}

export class ArtifactStore {
  private readonly entries = new Map<string, Entry>();
  private reserved = 0;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxArtifacts: number;
  readonly maxArtifactBytes: number;
  private readonly maxTotalBytes: number;
  readonly inlineBytes: number;
  private readonly dir: string | undefined;
  private readonly root: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** Files whose deletion failed, with the failed attempts so far. */
  private readonly pendingDelete = new Map<string, number>();

  /** `root` is a private directory of this host (extension storage); undefined disables artifacts (output stays inline). */
  constructor(root: string | undefined, o: ArtifactOptions = {}) {
    this.now = o.now ?? Date.now;
    this.ttlMs = o.ttlMs ?? DEFAULTS.ttlMs;
    this.maxArtifacts = o.maxArtifacts ?? DEFAULTS.maxArtifacts;
    this.maxArtifactBytes = o.maxArtifactBytes ?? DEFAULTS.maxArtifactBytes;
    this.maxTotalBytes = o.maxTotalBytes ?? DEFAULTS.maxTotalBytes;
    this.inlineBytes = o.inlineBytes ?? INLINE_BYTES;
    this.dir = root === undefined ? undefined : join(root, `host-${randomBytes(8).toString("hex")}`);
    this.root = root;
    if (root !== undefined) {
      sweep(root, this.now(), this.dir);
      const every = o.sweepMs ?? DEFAULTS.sweepMs;
      if (every > 0) {
        this.timer = setInterval(() => this.sweepNow(), every);
        this.timer.unref();
      }
    }
  }

  /** Makes sure the directory exists, for every new file: it may have been removed from outside since the last one. */
  private prepare(): boolean {
    if (this.dir === undefined) return false;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    return true;
  }

  /** A writer for one run's output. */
  writer(env: ExecutionEnvelope, kind: string, inlineBytes?: number): ArtifactWriter {
    return new ArtifactWriter(this, env, kind, inlineBytes);
  }

  /** Called by a writer when its output outgrew the inline window. */
  create(env: ExecutionEnvelope, kind: string): Entry {
    this.prune();
    const id = `art-${randomBytes(16).toString("hex")}`;
    const e: Entry = { id, caller: env.callerId, generation: env.activationGeneration, operationId: env.operationId, agentId: env.agentId, kind, file: this.dir === undefined ? "" : join(this.dir, id), state: "writing", flushed: 0, complete: false, capped: false, dropped: 0, createdAt: this.now(), note: undefined, removed: false, held: 0 };
    if (!this.prepare()) {
      e.state = "failed";
      e.note = "artifact storage is not available";
    }
    this.entries.set(id, e);
    // completed artifacts make room for the count limit
    while (this.entries.size > this.maxArtifacts) {
      const victim = this.victim(e) ?? (e.state === "failed" ? e : undefined);
      if (!victim) break;
      this.remove(victim.id);
    }
    return e;
  }

  /** The finished artifact that makes room for `e`: its owner's own oldest first, another caller's only when that one has none. */
  private victim(e: Entry): Entry | undefined {
    return victimFor([...this.entries.values()].filter((x) => x !== e && (x.complete || x.state === "failed")), e, (x) => x);
  }

  /** Accounts for `n` more bytes of `e`; false when the total budget cannot be met even after dropping finished artifacts. */
  reserve(e: Entry, n: number): boolean {
    while (this.reserved + n > this.maxTotalBytes) {
      const victim = this.victim(e);
      if (!victim) return false;
      this.remove(victim.id);
    }
    this.reserved += n;
    e.held += n;
    return true;
  }

  /** Gives back reserved bytes that were never stored (never more than the entry still holds). */
  release(e: Entry, n: number): void {
    const m = Math.max(0, Math.min(n, e.held));
    e.held -= m;
    this.reserved = Math.max(0, this.reserved - m);
  }

  info(e: Entry): ArtifactInfo {
    return { id: e.id, kind: e.kind, state: e.state, bytes: e.flushed, complete: e.complete, capped: e.capped, droppedBytes: e.dropped, contentType: "text/plain; charset=utf-8", masked: true, createdAt: e.createdAt, expiresInMs: Math.max(0, e.createdAt + this.ttlMs - this.now()), ...(e.note ? { note: e.note } : {}) };
  }

  /** The artifact of this caller in this activation; every other case answers the same way. */
  get(env: ExecutionEnvelope, id: string): Entry {
    this.prune();
    const e = this.entries.get(id);
    if (!e || e.caller !== env.callerId || e.generation !== env.activationGeneration || e.agentId !== env.agentId) throw new ProtocolError("InvalidRequest", "no such artifact (it may have expired, or belong to another caller or workspace activation)");
    return e;
  }

  /** One page of bytes from `offset`, cut on character boundaries. */
  async read(env: ExecutionEnvelope, id: string, offset: number, limit: number): Promise<{ info: ArtifactInfo; offset: number; nextOffset: number; text: string; eof: boolean }> {
    const e = this.get(env, id);
    if (e.state === "failed" && e.flushed === 0) throw new ProtocolError("Conflict", e.note ?? "the artifact is unavailable");
    const size = e.flushed;
    if (!Number.isInteger(offset) || offset < 0) throw new ProtocolError("InvalidRequest", "offset must be a non-negative integer");
    const want = Math.max(1, Math.min(limit, MAX_PAGE_BYTES));
    if (offset >= size) return { info: this.info(e), offset: size, nextOffset: size, text: "", eof: e.complete };
    // A file that was removed or cannot be read from outside is a typed answer; the system's own message names the private path.
    const h = await open(e.file, "r").catch(() => {
      throw new ProtocolError("Conflict", "the stored output is no longer available");
    });
    try {
      const buf = Buffer.alloc(Math.min(want + 4, size - offset));
      const { bytesRead } = await h.read(buf, 0, buf.length, offset).catch(() => {
        throw new ProtocolError("Conflict", "the stored output is no longer available");
      });
      let start = 0;
      while (start < bytesRead && start < 4 && (buf[start]! & 0xc0) === 0x80) start++; // began inside a character
      let end = Math.min(bytesRead, start + want);
      // Everything stored ends on a character boundary, so only a cut inside the file can split a character.
      while (end < bytesRead && end > start && (buf[end]! & 0xc0) === 0x80) end--;
      const text = buf.subarray(start, end).toString("utf8");
      const next = offset + end;
      return { info: this.info(e), offset: offset + start, nextOffset: next, text, eof: e.complete && next >= size };
    } finally {
      await h.close();
    }
  }

  private remove(id: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.delete(id);
    e.removed = true;
    this.reserved = Math.max(0, this.reserved - e.held);
    e.held = 0;
    if (e.file !== "") this.discard(e.file);
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const e of [...this.entries.values()]) if (e.createdAt < cutoff && (e.complete || e.state === "failed")) this.remove(e.id);
  }

  /**
   * The periodic sweep (also callable directly): drops finished artifacts past their deadline, then the oldest finished ones while
   * the count or byte budget is exceeded, retries files whose deletion failed (a Windows file still held open stays "delete
   * pending" for a moment), and removes directories of crashed hosts. An artifact that is still being written is never touched.
   */
  sweepNow(): void {
    this.prune();
    const finished = (): Entry | undefined => [...this.entries.values()].find((x) => x.complete || x.state === "failed");
    while (this.entries.size > this.maxArtifacts) {
      const v = finished();
      if (!v) break;
      this.remove(v.id);
    }
    while (this.reserved > this.maxTotalBytes) {
      const v = finished();
      if (!v) break;
      this.remove(v.id);
    }
    for (const file of [...this.pendingDelete.keys()]) this.discard(file);
    if (this.root === undefined || this.dir === undefined) return;
    try {
      // Other windows sweep the same root and tell a directory in use from one a crash left behind by its age.
      const s = this.now() / 1000;
      utimesSync(this.dir, s, s);
    } catch { /* nothing stored yet */ }
    sweep(this.root, this.now(), this.dir);
  }

  /** Deletes a file with a few quick retries; a failure is remembered and retried by later sweeps, a bounded number of times. */
  private discard(file: string): void {
    void rm(file, { force: true, maxRetries: 3, retryDelay: 25 }).then(
      () => void this.pendingDelete.delete(file),
      () => {
        const n = (this.pendingDelete.get(file) ?? 0) + 1;
        if (n < DELETE_ATTEMPTS) this.pendingDelete.set(file, n);
        else this.pendingDelete.delete(file);
      },
    );
  }

  /** Drops every artifact and its file (activation change, deactivation, uninstall of the host). */
  clear(keepGeneration?: number): void {
    for (const e of [...this.entries.values()]) if (e.generation !== keepGeneration) this.remove(e.id);
    if (keepGeneration === undefined) this.reserved = 0;
  }

  /** Removes this host's directory. */
  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.clear();
    if (this.dir !== undefined) rmSync(this.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  /** Counts for tests and diagnostics. */
  stats(): { artifacts: number; reservedBytes: number } {
    return { artifacts: this.entries.size, reservedBytes: this.reserved };
  }
}

/** Removes the directories of hosts that ended without cleaning up; `own` is the caller's and always stays. */
function sweep(root: string, now: number, own: string | undefined): void {
  try {
    for (const name of readdirSync(root)) {
      const p = join(root, name);
      if (!name.startsWith("host-") || p === own) continue;
      if (now - statSync(p).mtimeMs > STALE_DIR_MS) rmSync(p, { recursive: true, force: true });
    }
  } catch { /* nothing to sweep */ }
}

/** `artifact_read`: a page of a stored output of this caller, with its limits and expiry. */
export async function artifactRead(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  if (!c.artifacts) throw new ProtocolError("UnsupportedCapability", "output artifacts are not available in this workspace host");
  const id = typeof a["artifactId"] === "string" ? a["artifactId"] : "";
  const offset = typeof a["offset"] === "number" ? a["offset"] : 0;
  const limit = typeof a["limit"] === "number" ? a["limit"] : 16 * 1024;
  const r = await c.artifacts.read(env, id, offset, limit);
  const structured = { artifactId: id, ...r.info, offset: r.offset, nextOffset: r.nextOffset, eof: r.eof, pageBytes: Buffer.byteLength(r.text) };
  return { content: [{ type: "text", text: r.text }], structuredContent: structured };
}
