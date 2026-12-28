import { createHash } from "node:crypto";
import { ProtocolError } from "@codemcp/protocol";
import { isRunId } from "./subagent.js";

export interface ApprovalRequest {
  approvalId: string;
  fingerprint: string;
  expiresAtUnixMs: number;
  tool: string;
  category: string;
  principal: string;
  transport: string;
  workspaceIdentity: string;
  generation: number;
  operationId: string;
  summary: string[];
  /** What "allow for the session" would cover, in words; null when only "allow once" may be offered. */
  sessionScope: string | null;
  /** The stored proposal or plan the request is about; the prompt shows it, fetched from the workspace host. */
  subject: { kind: "proposal" | "plan"; id: string } | null;
  /** The exact command, file content or code the call would run or write, as the gateway validated it; null for tools with nothing executable. */
  preview: PreviewSource | null;
  /** The subagent run that asks, when it is one. */
  runId?: string;
}

/** The gateway's exact subject of a call. `text` is present exactly when `complete`; its byte length and SHA-256 are verified on parse. */
export interface PreviewSource {
  kind: "command" | "file" | "code" | "json" | "patch";
  complete: boolean;
  bytes: number;
  sha256: string;
  text?: string;
  cwd?: string;
  /** No directory was named and the command continues a persistent session, so it runs wherever that session is. */
  inSession?: boolean;
  /** The command runs on the bundled bash engine rather than the platform shell. */
  engine?: "embedded";
  /** The command runs in an isolated copy of the folder `root` names, not in the folder itself. */
  isolated?: boolean;
  root?: number;
  path?: string;
  overwrite?: boolean;
  language?: "py" | "js" | "ts";
  runtime?: "python" | "bun";
}

export type Decision = "allowOnce" | "allowSession" | "deny";

export interface ApprovalDeps {
  now(): number;
  /** Whether the workspace (on the workspace host) is trusted. Asked every time, never cached. */
  trusted(): Promise<boolean>;
  /** The lease this window currently holds, if any. */
  lease(): { generation: number; workspaceIdentity: string } | undefined;
  /** Shows the prompt and returns the user's choice; any dismissal must resolve to `deny`, and the surface must close when `signal` aborts. */
  prompt(req: ApprovalRequest, signal: AbortSignal): Promise<Decision>;
  log(line: string): void;
}

const str = (v: unknown, max: number): string => {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new ProtocolError("InvalidRequest", "malformed approval request");
  return v;
};

function parseSubject(v: unknown): ApprovalRequest["subject"] {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if ((o["kind"] !== "proposal" && o["kind"] !== "plan") || typeof o["id"] !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(o["id"])) return null;
  return { kind: o["kind"], id: o["id"] };
}

const PREVIEW_KINDS: readonly unknown[] = ["command", "file", "code", "json", "patch"];

/** Strict parse of the gateway's exact subject. Absent is null; present but inconsistent (wrong hash, wrong size, text where none is allowed) is refused. */
function parsePreview(v: unknown): PreviewSource | null {
  if (v === undefined || v === null) return null;
  const bad = (): ProtocolError => new ProtocolError("InvalidRequest", "malformed approval request");
  if (typeof v !== "object" || Array.isArray(v)) throw bad();
  const o = v as Record<string, unknown>;
  const kind = o["kind"];
  const bytes = o["bytes"];
  const sha = o["sha256"];
  const text = o["text"];
  if (!PREVIEW_KINDS.includes(kind) || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) throw bad();
  if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha) || typeof o["complete"] !== "boolean") throw bad();
  const out: PreviewSource = { kind: kind as PreviewSource["kind"], complete: o["complete"], bytes, sha256: sha };
  if (o["complete"]) {
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") !== bytes || createHash("sha256").update(text, "utf8").digest("hex") !== sha) throw bad();
    out.text = text;
  } else if (text !== undefined) throw bad();
  if (typeof o["cwd"] === "string" && o["cwd"].length <= 4096) out.cwd = o["cwd"];
  if (o["inSession"] === true) out.inSession = true;
  if (typeof o["shell"] === "string" && o["shell"].startsWith("embedded bash engine")) out.engine = "embedded";
  if (o["isolated"] === true) out.isolated = true;
  if (typeof o["root"] === "number" && Number.isSafeInteger(o["root"]) && o["root"] >= 0) out.root = o["root"];
  if (typeof o["path"] === "string" && o["path"].length <= 4096) out.path = o["path"];
  if (typeof o["overwrite"] === "boolean") out.overwrite = o["overwrite"];
  if (kind === "code") {
    const language = o["language"];
    const runtime = o["runtime"];
    if (!((language === "py" && runtime === "python") || ((language === "js" || language === "ts") && runtime === "bun"))) throw bad();
    out.language = language;
    out.runtime = runtime;
  }
  return out;
}

/**
 * The largest summary a prompt takes: lines, and UTF-16 units of one line. The gateway refuses a longer one before it asks
 * (`governance::shown`); crates/gateway/tests/fixtures/approval-limits.json pins both sides.
 */
export const SUMMARY_LIMITS = { lines: 24, lineUnits: 32 * 1024 } as const;

/** Strict parse of the gateway's `ui.approve` payload (untrusted input as far as the UI is concerned). */
export function parseRequest(p: unknown): ApprovalRequest {
  if (typeof p !== "object" || p === null) throw new ProtocolError("InvalidRequest", "malformed approval request");
  const o = p as Record<string, unknown>;
  const summary = o["summary"];
  if (!Array.isArray(summary) || summary.length > SUMMARY_LIMITS.lines || summary.some((l) => typeof l !== "string" || l.length > SUMMARY_LIMITS.lineUnits)) throw new ProtocolError("InvalidRequest", "malformed approval request");
  const gen = o["generation"];
  const exp = o["expiresAtUnixMs"];
  if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 0 || typeof exp !== "number" || !Number.isFinite(exp)) throw new ProtocolError("InvalidRequest", "malformed approval request");
  const runId = o["agentId"];
  return {
    ...(isRunId(runId) ? { runId } : {}),
    approvalId: str(o["approvalId"], 128), fingerprint: str(o["fingerprint"], 128), expiresAtUnixMs: exp, tool: str(o["tool"], 64), category: str(o["category"], 16),
    principal: str(o["principal"], 256), transport: str(o["transport"], 64), workspaceIdentity: str(o["workspaceIdentity"], 128), generation: gen, operationId: str(o["operationId"], 128),
    summary: summary as string[],
    subject: parseSubject(o["subject"]),
    preview: parsePreview(o["preview"]),
    sessionScope: typeof o["sessionScope"] === "string" && o["sessionScope"].length <= 120 ? o["sessionScope"] : null,
  };
}

/**
 * Presents approval requests one at a time (a queue, never overlapping modals) and answers exactly the request asked.
 * A request is refused, not prompted, when it is expired, belongs to a workspace/generation this window no longer
 * holds, or the workspace is untrusted; and an answer that arrives after expiry is discarded.
 */
export class Approvals {
  private chain: Promise<unknown> = Promise.resolve();
  private count = 0;
  private seq = 0;
  private readonly live = new Set<AbortController>();
  private readonly byId = new Map<string, AbortController>();
  private readonly waiting = new Map<number, { tool: string; principal: string; sinceUnixMs: number; runId?: string }>();
  /** Most recent decisions first (this window only; kept in memory, never persisted). */
  readonly history: { atUnixMs: number; tool: string; category: string; principal: string; result: "allowOnce" | "allowSession" | "deny" | "expired" | "refused" }[] = [];
  private listeners = new Set<() => void>();

  constructor(private readonly d: ApprovalDeps) {}

  get pending(): number {
    return this.count;
  }

  /** Requests currently waiting for the user (metadata only). */
  pendingList(): { tool: string; principal: string; sinceUnixMs: number; runId?: string }[] {
    return [...this.waiting.values()];
  }

  private record(req: ApprovalRequest, result: Approvals["history"][number]["result"]): void {
    this.history.unshift({ atUnixMs: this.d.now(), tool: req.tool, category: req.category, principal: req.principal, result });
    this.history.length = Math.min(this.history.length, 50);
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private bump(n: number): void {
    this.count += n;
    for (const l of this.listeners) l();
  }

  /** Takes down every request still pending (queued or on screen) when the workspace host disconnects or the lease is lost. Nobody decided them. */
  cancelAll(): void {
    for (const c of this.live) c.abort(new ProtocolError("ApprovalDenied", "the window lost its workspace host while the approval request was open"));
  }

  handle(payload: unknown): Promise<Record<string, unknown>> {
    const req = parseRequest(payload);
    const key = ++this.seq;
    const ac = new AbortController();
    this.live.add(ac);
    this.byId.set(req.approvalId, ac);
    this.waiting.set(key, { tool: req.tool, principal: req.principal, sinceUnixMs: this.d.now(), ...(req.runId !== undefined ? { runId: req.runId } : {}) });
    this.bump(1);
    const run = this.chain.then(() => this.ask(req, ac.signal), () => this.ask(req, ac.signal));

    this.chain = run.catch(() => undefined);
    return run
      .then(
        (r) => { this.record(req, r["decision"] as "allowOnce" | "allowSession" | "deny"); return r; },
        (e: unknown) => { this.record(req, e instanceof ProtocolError && e.code === "DeadlineExceeded" ? "expired" : "refused"); throw e; },
      )
      .finally(() => { this.live.delete(ac); if (this.byId.get(req.approvalId) === ac) this.byId.delete(req.approvalId); this.waiting.delete(key); this.bump(-1); });
  }

  /**
   * Takes one request down (queued or on screen) because the gateway no longer waits for it: the call that asked was stopped.
   * Nothing is answered; the prompt simply ends. False when no such request is pending.
   */
  withdraw(approvalId: string): boolean {
    const ac = this.byId.get(approvalId);
    if (ac === undefined) return false;
    ac.abort(new ProtocolError("Cancelled", "the approval request was cancelled"));
    return true;
  }

  /** Throws why the request cannot be decided any more. Only a person's answer is a denial, so each reason has a code of its own. */
  private check(req: ApprovalRequest, signal: AbortSignal): void {
    const l = this.d.lease();
    if (!l || l.generation !== req.generation || l.workspaceIdentity !== req.workspaceIdentity) throw new ProtocolError("WorkspaceChanged", "the request belongs to a workspace that is no longer active in this window");
    if (this.d.now() >= req.expiresAtUnixMs) throw new ProtocolError("DeadlineExceeded", "the approval request expired");
    if (signal.aborted) throw signal.reason as Error;
  }

  private async ask(req: ApprovalRequest, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.check(req, signal);
    if (!(await this.d.trusted())) throw new ProtocolError("UntrustedWorkspace", "this workspace is not trusted; commands and edits are disabled");
    this.check(req, signal); // the queue may have made us wait
    let decision: Decision;
    try {
      decision = await this.d.prompt(req, signal);
    } finally {
      // The host disconnected, the lease was lost or time ran out while the surface was open: that, and not what came of the surface, is the answer.
      this.check(req, signal);
    }
    return { approvalId: req.approvalId, fingerprint: req.fingerprint, decision };
  }
}
