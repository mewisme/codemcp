// Sends the definition files of this window's roots and of the global directory to the gateway (`capabilities.sync`).
// Only files are read: nothing here starts a process or touches the network.
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { discoverSources, type DiscoveryRoot, type SourceFile, type SourceProblem, type Sources, type UnreadSource } from "../workspace/capabilities/discovery.js";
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
/** Files that did not fit and are named one by one. */
const MAX_OMITTED = 50;
export const SYNC_DEBOUNCE_MS = 300;

/** `items` as one problem per directory above them. What is not named still has to count as overriding. */
function perDirectory(items: readonly UnreadSource[], code: string): SourceProblem[] {
  const found = new Map<string, { source: UnreadSource; count: number }>();
  for (const { scope, root, path } of items) {
    const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const key = JSON.stringify([scope, root, dir]);
    const entry = found.get(key);
    if (entry) entry.count++;
    else found.set(key, { source: { scope, ...(root === undefined ? {} : { root }), path: dir }, count: 1 });
  }
  return [...found.values()].map(({ source, count }) => ({ path: source.path, code, message: `${source.root === undefined ? "" : `root ${source.root}: `}${count} more files or directories in ${source.path || "the global configuration"} (${source.scope}) could not be used`, source }));
}

/**
 * At most `max` problems named one by one, then the directories of the rest: a definition directory, or, when even those
 * are too many, the configuration directory.
 */
function boundProblems(problems: readonly SourceProblem[], max: number, code: string): SourceProblem[] {
  if (problems.length <= max) return [...problems];
  const rest = problems.slice(max).flatMap((p) => (p.source ? [p.source] : []));
  const definition = (s: UnreadSource): boolean => s.path.split("/").length > (s.scope === "global" ? 1 : 2);
  const directories = perDirectory(rest.filter(definition), code);
  const named = problems.slice(max).filter((p) => p.source && !definition(p.source));
  if (directories.length + named.length <= max) return [...problems.slice(0, max), ...directories, ...named];
  return [...problems.slice(0, max), ...perDirectory([...directories, ...named].map((p) => p.source!), code)];
}

/**
 * Fits the sources into the payload budget. Server, settings and lock files go in before other definitions; whatever does
 * not fit is named in `problems`, never cut.
 */
export function buildPayload(seq: number, trusted: boolean, roots: DiscoveryRoot[], sources: Sources, enabled = true): SyncPayload {
  const problems = boundProblems(sources.problems, MAX_PROBLEMS, "tooManyProblems");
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
  problems.push(...boundProblems(omitted.map(({ scope, root, path }) => ({
    path,
    code: "payloadTooLarge",
    message: `${root === undefined ? path : `root ${root}: ${path}`} (${scope}) was not sent: the definitions exceed ${MAX_PAYLOAD_BYTES} bytes`,
    source: { scope, ...(root === undefined ? {} : { root }), path },
  })), MAX_OMITTED, "payloadTooLarge"));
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
