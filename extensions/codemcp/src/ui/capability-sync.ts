// Sends the definition files of this window's roots and of the global directory to the gateway (`capabilities.sync`).
// Only files are read: nothing here starts a process or touches the network.
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { discoverSources, type DiscoveryRoot, type SourceFile, type SourceProblem, type Sources } from "../workspace/capabilities/discovery.js";
import type { GlobalDir } from "../workspace/capabilities/layout.js";
import { parseEffective } from "../workspace/capabilities/effective.js";

export interface SyncPayload {
  seq: number;
  trusted: boolean;
  /** False: the capability infrastructure is off; no definition is sent and the gateway offers none. */
  enabled: boolean;
  roots: DiscoveryRoot[];
  files: SourceFile[];
  problems: SourceProblem[];
}

/** Total size of the payload as JSON; the IPC frame itself is limited to 1 MiB. */
export const MAX_PAYLOAD_BYTES = 768 * 1024;
const MAX_PROBLEMS = 200;
export const SYNC_DEBOUNCE_MS = 300;

/**
 * Fits the sources into the payload budget. Server, settings and lock files go in before other definitions; whatever does
 * not fit is named in `problems`, never cut.
 */
export function buildPayload(seq: number, trusted: boolean, roots: DiscoveryRoot[], sources: Sources, enabled = true): SyncPayload {
  const problems = sources.problems.slice(0, MAX_PROBLEMS);
  const payload: SyncPayload = { seq, trusted, enabled, roots, files: [], problems };
  const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value)) + 1;
  let used = size(payload);
  const omitted: SourceFile[] = [];
  // A configuration file sits directly in its directory (`mcp.json`, `.cm/mcp.json`); a definition is one level down.
  const rank = (f: SourceFile): number => (f.path.split("/").at(-2)?.startsWith(".") === false ? 1 : 0);
  // Room kept for the problems that name what was left out.
  const limit = MAX_PAYLOAD_BYTES - 32 * 1024;
  for (const file of [...sources.files].sort((a, b) => rank(a) - rank(b))) {
    const bytes = size(file);
    if (used + bytes > limit) omitted.push(file);
    else {
      used += bytes;
      payload.files.push(file);
    }
  }
  for (const [i, f] of omitted.entries()) {
    const where = f.root === undefined ? f.path : `root ${f.root}: ${f.path}`;
    const problem = i < 50
      ? { path: f.path, code: "payloadTooLarge", message: `${where} (${f.scope}) was not sent: the definitions exceed ${MAX_PAYLOAD_BYTES} bytes` }
      : { path: "", code: "payloadTooLarge", message: `${omitted.length - i} more files were not sent` };
    problems.push(problem);
    if (i >= 50) break;
  }
  return payload;
}

export interface CapabilitySyncDeps {
  request(method: string, payload: Record<string, unknown>): Promise<unknown>;
  roots(): DiscoveryRoot[];
  trusted(): boolean;
  /** `codemcp.capabilities.enabled`. */
  enabled(): boolean;
  globalDir(): GlobalDir;
  log(line: string): void;
  /** The gateway accepted these sources. */
  synced?(sources: Sources): void;
}

/** One sync at a time, in order; changes that arrive meanwhile are covered by one more pass. */
export class CapabilitySync {
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private dirty = false;
  private disposed = false;

  constructor(private readonly d: CapabilitySyncDeps) {}

  /** Syncs once the changes have been quiet for a moment. */
  schedule(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), SYNC_DEBOUNCE_MS);
  }

  /** Syncs now. Never rejects: what cannot be delivered is sent again on the next link or change. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.dirty = true;
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.dirty && !this.disposed) {
      this.dirty = false;
      try {
        const roots = this.d.roots();
        const enabled = this.d.enabled();
        // Off: nothing is read; the files stay as they are.
        const sources = enabled ? await discoverSources(roots, this.d.globalDir()) : { files: [], problems: [] };
        if (this.dirty) continue; // already stale
        await this.d.request("capabilities.sync", buildPayload(++this.seq, this.d.trusted(), roots, sources, enabled) as unknown as Record<string, unknown>);
        this.d.synced?.(sources);
      } catch (e) {
        // Not attached yet, or a gateway without this method: both are expected here.
        if (e instanceof ProtocolError && (e.code === "UnknownMethod" || e.code === "TransportUnavailable")) continue;
        this.d.log(`capability sync failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}

export interface EffectiveRelayDeps {
  request(method: string, payload: Record<string, unknown>): Promise<unknown>;
  /** A call to this window's workspace host over the bridge. */
  host(method: string, payload: Record<string, unknown>): Promise<unknown>;
  log(line: string): void;
}

/**
 * Hands the rules and skill filter the gateway resolved (`capabilities.effective`) to the workspace host, which builds the
 * project context and serves skills. One at a time; what changes meanwhile is read once more, so the newest answer wins.
 */
export class EffectiveRelay {
  private running: Promise<void> | undefined;
  private dirty = false;

  constructor(private readonly d: EffectiveRelayDeps) {}

  /** Never rejects. */
  refresh(): Promise<void> {
    this.dirty = true;
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      try {
        const effective = parseEffective(await this.d.request("capabilities.effective", {}));
        if (!effective) throw new ProtocolError("Internal", "the gateway's answer could not be read");
        await this.d.host("capabilities.apply", { ...effective });
      } catch (e) {
        if (e instanceof ProtocolError && (e.code === "UnknownMethod" || e.code === "TransportUnavailable")) continue;
        this.d.log(`capability context not applied: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      }
    }
  }
}
