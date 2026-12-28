// The Activity & Data feed: what the Control Center shows of the gateway's durable trace. The gateway is the source of truth;
// this class holds a bounded window of it (never payload text beyond a short excerpt), keeps it current from the live event
// stream and never invents data. Stream state machine (UX_AND_LIVE_STREAM): idle -> connecting -> live <-> reconnecting /
// disconnected; "paused" only freezes what is DRAWN, capture and the stream go on. The page is subscribed only while it is
// visible; coming back resumes from the last cursor or says plainly that events were missed.
//
// Free of `vscode` so the rules are testable.

export type StreamState = "idle" | "connecting" | "live" | "reconnecting" | "disconnected" | "unavailable";
/** `source` exists only for a Code Mode run (`execute`), where it is the tab a call opens on. */
export const TRACE_TABS = ["source", "overview", "input", "output", "changes", "timeline", "artifacts"] as const;
export type TraceTab = (typeof TRACE_TABS)[number];
export const isTraceTab = (v: unknown): v is TraceTab => typeof v === "string" && (TRACE_TABS as readonly string[]).includes(v);
export const STATUS_FILTERS = ["all", "running", "failed", "denied", "completed"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];
export const isStatusFilter = (v: unknown): v is StatusFilter => typeof v === "string" && (STATUS_FILTERS as readonly string[]).includes(v);

export interface CaptureField { state: string; bytes: number | null }
export interface TraceCall {
  firstSeq: number; spanId: string; traceId: string; parentOperationId: string | null; operationId: string | null;
  tool: string; category: string; principal: string; /** The OAuth client's display name, when the gateway could name the caller. */ clientName: string | null; ingress: string; workspace: string | null; generation: number | null;
  agentId: string | null; attempt: number | null; startedMs: number; finishedMs: number | null; status: string; outcome: string | null;
  approval: string | null; mode: string | null; durationMs: number | null; summary: string;
  input: CaptureField; output: CaptureField; delivery: string; lastSeq: number; epoch: number;
  /** A process, test run or session this call started: it has its own lifetime, which the call ending does not describe. */
  resourceId: string | null;
}
export interface TraceEvent { seq: number; type: string; atMs: number; status: string | null; detail: unknown }
export interface PayloadInfo { kind: string; state: string; bytes: number; originalBytes: number; redactions: number }
export interface TraceDetail { call: TraceCall; events: TraceEvent[]; payloads: PayloadInfo[]; children: TraceCall[] }
export interface Excerpt { text: string; truncated: boolean; state: string; totalBytes: number; originalBytes: number; redactions: number }
export interface TraceCounts { all: number; running: number; failed: number; denied: number }
export interface TraceHealth {
  available: boolean; state: string; reason?: string; queueDepth?: number; dropped?: number; lastError?: string | null; calls?: number; events?: number;
  indexBytes?: number; payloadBytes?: number; head?: number; epoch?: number; aclVerified?: boolean; recoveredFromCorruption?: boolean;
  policy?: TracePolicy;
}
export interface TracePolicy { mode: "metadata_only" | "safe_full" | "debug"; debugExpiresMs: number | null; ttlDays: number; maxBytes: number; maxCalls: number; maxPayloadBytes: number }

export interface TraceView {
  stream: StreamState;
  paused: boolean;
  /** Calls that appeared or finished while the page was paused. */
  newCount: number;
  gap?: { reason: string } | undefined;
  scope: "workspace" | "all";
  text: string;
  status: StatusFilter;
  rows: TraceCall[];
  total: number;
  counts: TraceCounts;
  hasMore: boolean;
  /** The person paged so far back that the newest calls are no longer among the rows. */
  hasNewer: boolean;
  loaded: boolean;
  selected?: string | undefined;
  tab: TraceTab;
  detail?: TraceDetail | undefined;
  detailError?: string | undefined;
  excerpts: Partial<Record<"input" | "output" | "error", Excerpt>>;
  /** The masked execution log of a command the selected call ran, followed while it runs (its own stream, not the trace). */
  live?: { text: string; running: boolean } | undefined;
  health?: TraceHealth | undefined;
  error?: string | undefined;
}

export interface FeedDeps {
  /** Where the masked stdout/stderr of a command live (the host's execution log). Optional: absent, the tail is simply not offered. */
  tail?: {
    find(operationId: string, resourceId: string | null): Promise<string | undefined>;
    read(logId: string, offset: number): Promise<{ text: string; next: number; running: boolean } | undefined>;
  };
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  log(line: string): void;
}

/** The most calls kept in memory: a window of the history that moves to older calls as the person pages back. */
const MAX_ROWS = 5000;
/** Calls read per request: the newest 100 up front, and 100 more each time the person pages past what is loaded. */
const PAGE = 100;
const EXCERPT = 4096;
/** A Code Mode run shows more of its result, and its input whole (the code is at most 64 KiB; the cap is for debug capture). */
const RUN_EXCERPT = 64 * 1024;
const SOURCE_PAGE = 256 * 1024;
const SOURCE_MAX = 1024 * 1024;
const OPEN = new Set(["received", "awaiting_approval", "dispatched", "running"]);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const field = (v: unknown): CaptureField => {
  const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return { state: str(o["state"]) ?? "unavailable", bytes: num(o["bytes"]) };
};

/** Reads one call as the gateway sent it; anything that is not a call is dropped. */
export function asCall(raw: unknown): TraceCall | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const firstSeq = num(o["firstSeq"]);
  const spanId = str(o["spanId"]);
  if (firstSeq === null || spanId === null || str(o["tool"]) === null) return undefined;
  return {
    firstSeq, spanId, traceId: str(o["traceId"]) ?? "", parentOperationId: str(o["parentOperationId"]), operationId: str(o["operationId"]),
    tool: str(o["tool"]) ?? "", category: str(o["category"]) ?? "", principal: str(o["principal"]) ?? "", clientName: str(o["clientName"]), ingress: str(o["ingress"]) ?? "",
    workspace: str(o["workspace"]), generation: num(o["generation"]), agentId: str(o["agentId"]), attempt: num(o["attempt"]),
    startedMs: num(o["startedMs"]) ?? 0, finishedMs: num(o["finishedMs"]), status: str(o["status"]) ?? "unknown", outcome: str(o["outcome"]),
    approval: str(o["approval"]), mode: str(o["mode"]), durationMs: num(o["durationMs"]), summary: str(o["summary"]) ?? "",
    input: field(o["input"]), output: field(o["output"]), delivery: str(o["delivery"]) ?? "not_tracked", lastSeq: num(o["lastSeq"]) ?? firstSeq, epoch: num(o["epoch"]) ?? 0, resourceId: str(o["resourceId"]),
  };
}

export const isOpen = (c: Pick<TraceCall, "status">): boolean => OPEN.has(c.status);

/** Whether a call belongs in the list under the filter (the same rules the gateway applies to a page). */
export function matches(c: TraceCall, status: StatusFilter, text: string): boolean {
  if (status === "running" && !isOpen(c)) return false;
  if (status === "failed" && c.status !== "failed" && c.status !== "unknown") return false;
  if (status === "denied" && c.status !== "denied") return false;
  if (status === "completed" && c.status !== "completed") return false;
  const t = text.trim().toLowerCase();
  if (t === "") return true;
  return [c.tool, c.principal, c.clientName ?? "", c.operationId ?? "", c.agentId ?? "", c.summary].some((x) => x.toLowerCase().includes(t));
}

const emptyCounts = (): TraceCounts => ({ all: 0, running: 0, failed: 0, denied: 0 });

export class TraceFeed {
  private stream: StreamState = "idle";
  private visible = false;
  private holds = 0;
  /** Holders that show the page; the live log holds the stream without drawing anything. */
  private pageHolds = 0;
  private debugTimer: unknown;
  private paused = false;
  private frozen: { rows: TraceCall[]; total: number; counts: TraceCounts } | undefined;
  private newCount = 0;
  private readonly pausedSpans = new Set<string>();
  private gap: { reason: string } | undefined;
  private scope: "workspace" | "all" = "workspace";
  private text = "";
  private status: StatusFilter = "all";
  private rows: TraceCall[] = [];
  private readonly clientNames = new Map<string, string>();
  private loadingMore = false;
  private hasNewer = false;
  /** Counts the times the list started over: a page asked for before that belongs to another list. */
  private listGeneration = 0;
  private total = 0;
  private counts = emptyCounts();
  private next: number | undefined;
  private loaded = false;
  private selected: string | undefined;
  /** The tab the user picked for the selected call; unset: the call's own default. */
  private tab: TraceTab | undefined;
  private detail: TraceDetail | undefined;
  private detailError: string | undefined;
  private excerpts: TraceView["excerpts"] = {};
  private live: { text: string; running: boolean } | undefined;
  private tailGen = 0;
  private health: TraceHealth | undefined;
  private error: string | undefined;
  private cursor: number | undefined;
  private epoch: number | undefined;
  private connecting = false;
  private reloadAfterConnect = false;
  private buffered: Record<string, unknown>[] = [];
  private generation = 0;
  private timers = new Map<string, unknown>();
  private readonly listeners = new Set<() => void>();
  /** Every committed event the page was given, for the Output Channel and tests: delivered after it was applied. */
  private readonly tailers = new Set<(call: TraceCall, type: string, at: number) => void>();

  constructor(private readonly d: FeedDeps) {}

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => { this.listeners.delete(fn); } };
  }

  /** Called for every event after it was accepted in order (the live Output Channel uses it). */
  onEvent(fn: (call: TraceCall, type: string, at: number) => void): { dispose(): void } {
    this.tailers.add(fn);
    return { dispose: () => { this.tailers.delete(fn); } };
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  view(): TraceView {
    const f = this.paused ? this.frozen : undefined;
    return {
      stream: this.stream, paused: this.paused, newCount: this.newCount, gap: this.gap, scope: this.scope, text: this.text, status: this.status,
      rows: f ? f.rows : this.rows, total: f ? f.total : this.total, counts: f ? f.counts : this.counts, hasMore: this.next !== undefined, hasNewer: this.hasNewer, loaded: this.loaded,
      selected: this.selected, tab: this.tab ?? (this.detail?.call.tool === "execute" ? "source" : "overview"), detail: this.detail, detailError: this.detailError, excerpts: this.excerpts, live: this.live, health: this.health, error: this.error,
    };
  }

  // ---------------------------------------------------------------------------------------------------- lifecycle

  /**
   * Something needs the live feed (the Activity page while it is visible, the live log while it is open). The stream runs
   * while at least one holder exists; when the last lets go it unsubscribes and keeps its cursor. The output of a running
   * command is followed only while a holder shows the page.
   */
  acquire(page = true): { dispose(): void } {
    let held = true;
    this.holds++;
    if (this.holds === 1) this.setVisible(true);
    if (page && ++this.pageHolds === 1 && this.tab === "output" && this.live === undefined) void this.startTail();
    return { dispose: () => {
      if (!held) return;
      held = false;
      if (page && --this.pageHolds === 0) this.stopTail();
      this.holds--;
      if (this.holds === 0) this.setVisible(false);
    } };
  }

  private setVisible(v: boolean): void {
    if (v === this.visible) return;
    this.visible = v;
    if (v) void this.connect();
    else {
      this.generation++;
      this.connecting = false;
      this.buffered = [];
      this.clearDebugTimer();
      if (this.stream === "live" || this.stream === "connecting" || this.stream === "reconnecting") this.stream = "idle";
      void this.d.request("trace.unsubscribe", {}).catch(() => undefined);
      this.emit();
    }
  }

  /** The gateway connection came back (or was replaced). */
  attached(): void {
    if (this.visible) void this.connect();
  }

  /** The gateway connection ended: what is shown stays, labelled as disconnected. */
  detached(): void {
    this.generation++;
    this.connecting = false;
    this.buffered = [];
    if (this.visible) { this.stream = "disconnected"; this.emit(); }
  }

  private async connect(): Promise<void> {
    const gen = ++this.generation;
    this.connecting = true;
    this.buffered = [];
    this.stream = this.stream === "live" || this.stream === "disconnected" ? "reconnecting" : "connecting";
    this.emit();
    try {
      const params: Record<string, unknown> = { scope: this.scope };
      if (this.cursor !== undefined) params["afterSeq"] = this.cursor;
      if (this.epoch !== undefined) params["epoch"] = this.epoch;
      const r = await this.d.request("trace.subscribe", params);
      if (gen !== this.generation) return;
      const head = num(r["head"]) ?? 0;
      const gap = typeof r["gap"] === "object" && r["gap"] !== null ? { reason: str((r["gap"] as Record<string, unknown>)["reason"]) ?? "unknown" } : undefined;
      this.epoch = num(r["epoch"]) ?? this.epoch;
      const replay = Array.isArray(r["events"]) ? (r["events"] as unknown[]) : [];
      for (const e of replay) this.apply(e, true);
      this.cursor = Math.max(head, ...replay.map((e) => num((e as Record<string, unknown>)["seq"]) ?? 0));
      this.gap = gap;
      this.connecting = false;
      // The window is rebuilt from the store whenever the replay cannot be trusted to be complete or nothing was loaded yet.
      if (gap !== undefined || !this.loaded || this.reloadAfterConnect) await this.reload();
      this.reloadAfterConnect = false;
      if (gen !== this.generation) return;
      const queued = this.buffered;
      this.buffered = [];
      this.stream = "live";
      for (const b of queued) this.onBatch(b);
      void this.refreshHealth();
      this.emit();
    } catch (e) {
      if (gen !== this.generation) return;
      this.connecting = false;
      const unavailable = e instanceof Error && /not available|UnsupportedCapability/i.test(e.message);
      this.stream = unavailable ? "unavailable" : "disconnected";
      this.error = unavailable ? e.message : undefined;
      this.emit();
    }
  }

  /** A `trace.events` batch from the gateway. */
  handle(payload: Record<string, unknown>): void {
    if (this.connecting) { this.buffered.push(payload); if (this.buffered.length > 200) { this.buffered = []; this.reloadAfterConnect = true; } return; }
    this.onBatch(payload);
  }

  private onBatch(b: Record<string, unknown>): void {
    const after = num(b["after"]);
    const upTo = num(b["upTo"]);
    const epoch = num(b["epoch"]);
    if (after === null || upTo === null || this.cursor === undefined) return;
    if (upTo <= this.cursor) return; // already seen (a replay overlapped)
    if (after !== this.cursor || (epoch !== null && this.epoch !== undefined && epoch !== this.epoch)) {
      // A hole (or a clear): never splice. The gateway replays from the last cursor, or says exactly what it cannot replay.
      if (this.visible) void this.connect();
      return;
    }
    this.cursor = upTo;
    const evs = Array.isArray(b["events"]) ? (b["events"] as unknown[]) : [];
    for (const e of evs) this.apply(e, false);
    if (evs.length > 0) this.schedule("counts", 120, () => this.refreshCounts());
    this.emit();
  }

  private apply(raw: unknown, replay: boolean): void {
    if (typeof raw !== "object" || raw === null) return;
    const o = raw as Record<string, unknown>;
    const read = asCall(o["call"]);
    const type = str(o["type"]) ?? "";
    if (read === undefined) {
      if (type === "admin.cleared") this.schedule("reload", 0, () => void this.reload());
      // Lost events and a changed policy are what the health banners show.
      if (type === "capture.gap" || type === "admin.policy_changed") this.schedule("health", 120, () => void this.refreshHealth());
      return;
    }
    // A pushed call carries no client name: the remembered one goes on before the search looks at it.
    const name = read.clientName ?? this.clientNames.get(read.principal) ?? null;
    const call = name === read.clientName ? read : { ...read, clientName: name };
    if (matches(call, this.status, this.text)) this.upsert(call);
    else this.rows = this.rows.filter((r) => r.spanId !== call.spanId);
    if (this.paused && (type === "call.received" || type === "call.finished")) { this.pausedSpans.add(call.spanId); this.newCount = this.pausedSpans.size; }
    if (call.spanId === this.selected) this.schedule("detail", 300, () => void this.loadDetail());
    if (!replay) for (const t of [...this.tailers]) t(call, type, num(o["atMs"]) ?? 0);
  }

  private upsert(call: TraceCall): void {
    const i = this.rows.findIndex((r) => r.spanId === call.spanId);
    if (i >= 0) {
      const old = this.rows[i];
      if (old !== undefined && old.lastSeq > call.lastSeq) return; // an older event never overwrites a newer state
      this.rows[i] = call;
      return;
    }
    // Outside the window: a page reads it when the person gets there. Put in now, it would hide the calls in between.
    const newest = this.rows[0];
    if ((this.hasNewer && newest !== undefined && call.firstSeq > newest.firstSeq) || (this.next !== undefined && call.firstSeq < this.next)) return;
    this.rows.push(call);
    this.rows.sort((a, b) => b.firstSeq - a.firstSeq);
    if (this.rows.length > MAX_ROWS) { this.rows.length = MAX_ROWS; this.next = this.rows.at(-1)?.firstSeq; }
  }

  private schedule(key: string, ms: number, fn: () => void): void {
    if (this.timers.has(key)) return;
    this.timers.set(key, this.d.setTimeout(() => { this.timers.delete(key); fn(); }, ms));
  }

  // ---------------------------------------------------------------------------------------------------- reading

  private query(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { scope: this.scope, text: this.text, status: this.status === "all" ? "" : this.status, limit: PAGE, ...extra };
  }

  private async reload(): Promise<void> {
    const generation = ++this.listGeneration;
    try {
      const r = await this.d.request("trace.list", this.query());
      if (generation !== this.listGeneration) return;
      const calls = (Array.isArray(r["calls"]) ? (r["calls"] as unknown[]) : []).flatMap((c) => { const x = asCall(c); return x ? [x] : []; });
      this.learnNames(calls);
      this.rows = calls;
      this.hasNewer = false;
      this.total = num(r["total"]) ?? calls.length;
      this.counts = readCounts(r["counts"]);
      this.next = num(r["nextCursor"]) ?? undefined;
      this.epoch = num(r["epoch"]) ?? this.epoch;
      this.loaded = true;
      this.error = undefined;
      if (this.paused) this.frozen = { rows: this.rows, total: this.total, counts: this.counts };
    } catch (e) {
      this.error = e instanceof Error ? e.message : "request failed";
    }
    this.emit();
  }

  /** A call that arrives live has no client name yet; the name of the same caller seen in a read is used until the next read. */
  private learnNames(calls: readonly TraceCall[]): void {
    for (const c of calls) if (c.clientName !== null) this.clientNames.set(c.principal, c.clientName);
  }

  private async refreshCounts(): Promise<void> {
    const generation = this.listGeneration;
    try {
      const r = await this.d.request("trace.list", this.query({ limit: 1 }));
      if (generation !== this.listGeneration) return;
      this.total = num(r["total"]) ?? this.total;
      this.counts = readCounts(r["counts"]);
      this.emit();
    } catch { /* the next event retries */ }
  }

  async refreshHealth(): Promise<void> {
    try {
      const h = await this.d.request("trace.health", {});
      this.health = h as unknown as TraceHealth;
      if (h["available"] === false && this.stream !== "disconnected") this.stream = "unavailable";
    } catch { this.health = undefined; }
    this.watchDebugExpiry();
    this.emit();
  }

  private clearDebugTimer(): void {
    if (this.debugTimer !== undefined) this.d.clearTimeout(this.debugTimer);
    this.debugTimer = undefined;
  }

  /** Debug capture ends by itself and no event says so: read the health again when it does. */
  private watchDebugExpiry(): void {
    this.clearDebugTimer();
    const until = this.health?.policy?.debugExpiresMs;
    if (!this.visible || this.health?.policy?.mode !== "debug" || typeof until !== "number") return;
    this.debugTimer = this.d.setTimeout(() => { this.debugTimer = undefined; void this.refreshHealth(); }, Math.max(1000, until - Date.now() + 100));
  }

  /** The newest calls again, after paging so far back that they left the list. */
  loadNewest(): Promise<void> {
    return this.reload();
  }

  /** Older calls than those shown: the list is paged by cursor to the oldest call, and past the window the newest rows leave it. */
  async loadMore(): Promise<void> {
    // The page asks again for every batch it needs; a request already on its way answers for them all.
    if (this.next === undefined || this.loadingMore) return;
    this.loadingMore = true;
    const generation = this.listGeneration;
    try {
      const r = await this.d.request("trace.list", this.query({ cursor: this.next }));
      if (generation !== this.listGeneration) { this.loadingMore = false; return; }
      const calls = (Array.isArray(r["calls"]) ? (r["calls"] as unknown[]) : []).flatMap((c) => { const x = asCall(c); return x ? [x] : []; });
      this.learnNames(calls);
      this.next = num(r["nextCursor"]) ?? undefined;
      if (appendOlder(this.rows, calls)) this.hasNewer = true;
      // The frozen list takes the older calls only: what arrived while paused stays out of it.
      if (this.paused && this.frozen) {
        const rows = [...this.frozen.rows];
        appendOlder(rows, calls);
        this.frozen = { ...this.frozen, rows };
      }
    } catch (e) { this.error = e instanceof Error ? e.message : "request failed"; }
    this.loadingMore = false;
    this.emit();
  }

  // ---------------------------------------------------------------------------------------------------- user actions

  setFilter(f: { text?: string; status?: StatusFilter; scope?: "workspace" | "all" }): void {
    this.text = f.text ?? this.text;
    this.status = f.status ?? this.status;
    const scopeChanged = f.scope !== undefined && f.scope !== this.scope;
    this.scope = f.scope ?? this.scope;
    // Answers to the previous filter that are still on their way belong to another list.
    this.listGeneration++;
    this.loaded = false;
    this.emit();
    if (scopeChanged) { this.cursor = undefined; this.epoch = undefined; if (this.visible) void this.connect(); return; }
    void this.reload();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.newCount = 0;
    this.pausedSpans.clear();
    this.frozen = { rows: [...this.rows], total: this.total, counts: this.counts };
    this.emit();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.newCount = 0;
    this.pausedSpans.clear();
    this.frozen = undefined;
    this.emit();
  }

  /** Chooses a call for the details tab: unlike `select`, choosing the call that is already chosen keeps it. */
  open(span: string): void {
    if (this.selected !== span) this.select(span);
  }

  select(span: string | undefined): void {
    this.selected = span === this.selected ? undefined : span;
    this.detail = undefined;
    this.detailError = undefined;
    this.excerpts = {};
    this.tab = undefined;
    this.stopTail();
    this.emit();
    if (this.selected !== undefined) void this.loadDetail();
  }

  setTab(t: TraceTab): void {
    this.tab = t;
    this.emit();
    if (t === "output") void this.startTail(); else this.stopTail();
  }

  private stopTail(): void {
    this.tailGen++;
    this.live = undefined;
  }

  /** Follows the execution log of the selected call while it runs and the Output tab is open (about once a second, like the log viewer). */
  private async startTail(): Promise<void> {
    const tail = this.d.tail;
    const call = this.detail?.call;
    if (!tail || !call?.operationId || this.tab !== "output" || this.pageHolds === 0) return;
    const gen = ++this.tailGen;
    const span = call.spanId;
    let logId: string | undefined;
    try { logId = await tail.find(call.operationId, call.resourceId); } catch { return; }
    if (logId === undefined || gen !== this.tailGen) return;
    let offset = 0;
    let text = "";
    for (;;) {
      let page: { text: string; next: number; running: boolean } | undefined;
      try { page = await tail.read(logId, offset); } catch { return; }
      if (gen !== this.tailGen || this.selected !== span) return;
      if (page === undefined) return;
      offset = page.next;
      text = (text + page.text).slice(-16384);
      this.live = { text, running: page.running };
      this.emit();
      if (!page.running && page.text === "") return;
      await new Promise<void>((resolve) => { this.d.setTimeout(resolve, page.running ? 1000 : 0); });
      if (gen !== this.tailGen) return;
    }
  }

  /** The selected call and short excerpts of what was captured; the rest is paged on demand (never the whole payload). */
  private async loadDetail(): Promise<void> {
    const span = this.selected;
    if (span === undefined) return;
    try {
      const r = await this.d.request("trace.get", { spanId: span });
      if (this.selected !== span) return;
      const call = asCall(r["call"]);
      if (!call) throw new Error("unreadable call");
      const events = (Array.isArray(r["events"]) ? (r["events"] as Record<string, unknown>[]) : []).map((e): TraceEvent => ({ seq: num(e["seq"]) ?? 0, type: str(e["type"]) ?? "", atMs: num(e["atMs"]) ?? 0, status: str(e["status"]), detail: e["detail"] }));
      const payloads = (Array.isArray(r["payloads"]) ? (r["payloads"] as Record<string, unknown>[]) : []).map((p): PayloadInfo => ({ kind: str(p["kind"]) ?? "", state: str(p["state"]) ?? "", bytes: num(p["bytes"]) ?? 0, originalBytes: num(p["originalBytes"]) ?? 0, redactions: num(p["redactions"]) ?? 0 }));
      const children = (Array.isArray(r["children"]) ? (r["children"] as unknown[]) : []).flatMap((c) => { const x = asCall(c); return x ? [x] : []; });
      this.detail = { call, events, payloads, children };
      this.detailError = undefined;
      this.emit();
      const excerpts: TraceView["excerpts"] = {};
      const run = call.tool === "execute";
      for (const p of payloads) {
        if (p.kind !== "input" && p.kind !== "output" && p.kind !== "error") continue;
        // The code of a run is only extracted from its whole input, so that one is read to the end.
        const whole = run && p.kind === "input";
        const maxBytes = whole ? SOURCE_PAGE : run ? RUN_EXCERPT : EXCERPT;
        let x = await this.d.request("trace.payload", { spanId: span, kind: p.kind, offset: 0, maxBytes }).catch(() => undefined);
        if (this.selected !== span) return;
        if (!x) continue;
        let text = str(x["text"]) ?? "";
        let at = 0;
        while (whole && x["eof"] !== true && (num(x["nextOffset"]) ?? 0) > at && (num(x["nextOffset"]) ?? 0) < SOURCE_MAX) {
          at = num(x["nextOffset"])!;
          const more: Record<string, unknown> | undefined = await this.d.request("trace.payload", { spanId: span, kind: p.kind, offset: at, maxBytes }).catch(() => undefined);
          if (this.selected !== span) return;
          if (!more) break;
          x = more;
          text += str(x["text"]) ?? "";
        }
        excerpts[p.kind] = { text, truncated: x["eof"] !== true, state: str(x["state"]) ?? "", totalBytes: num(x["totalBytes"]) ?? 0, originalBytes: num(x["originalBytes"]) ?? 0, redactions: num(x["redactions"]) ?? 0 };
      }
      this.excerpts = excerpts;
      if (this.tab === "output" && this.live === undefined) void this.startTail();
    } catch (e) {
      if (this.selected !== span) return;
      this.detailError = e instanceof Error ? e.message : "request failed";
    }
    this.emit();
  }

  dispose(): void {
    this.stopTail();
    this.clearDebugTimer();
    for (const t of this.timers.values()) this.d.clearTimeout(t);
    this.timers.clear();
    this.listeners.clear();
    this.tailers.clear();
    this.generation++;
  }
}

/** Adds a page of older calls to `rows`, newest first. True when the newest rows had to leave the window. */
function appendOlder(rows: TraceCall[], older: readonly TraceCall[]): boolean {
  for (const c of older) if (!rows.some((x) => x.spanId === c.spanId)) rows.push(c);
  rows.sort((a, b) => b.firstSeq - a.firstSeq);
  if (rows.length <= MAX_ROWS) return false;
  rows.splice(0, rows.length - MAX_ROWS);
  return true;
}

function readCounts(v: unknown): TraceCounts {
  const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return { all: num(o["all"]) ?? 0, running: num(o["running"]) ?? 0, failed: num(o["failed"]) ?? 0, denied: num(o["denied"]) ?? 0 };
}
