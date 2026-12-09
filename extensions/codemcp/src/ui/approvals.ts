import { ProtocolError } from "@codemcp/protocol";
import { isManagedAgentId } from "./managed.js";
import { tr } from "../i18n.js";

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
  /** Set when the request comes from a bound managed child agent (an id that starts with `magent-`); `attempt` is null when the gateway did not say. */
  managed?: { agentId: string; attempt: number | null };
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

function parseManaged(o: Record<string, unknown>): ApprovalRequest["managed"] | undefined {
  const id = o["agentId"];
  if (!isManagedAgentId(id)) return undefined;
  const attempt = o["attempt"];
  return { agentId: id, attempt: typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : null };
}

/** Strict parse of the gateway's `ui.approve` payload (untrusted input as far as the UI is concerned). */
export function parseRequest(p: unknown): ApprovalRequest {
  if (typeof p !== "object" || p === null) throw new ProtocolError("InvalidRequest", "malformed approval request");
  const o = p as Record<string, unknown>;
  const summary = o["summary"];
  if (!Array.isArray(summary) || summary.length > 20 || summary.some((l) => typeof l !== "string" || l.length > 5000)) throw new ProtocolError("InvalidRequest", "malformed approval request");
  const gen = o["generation"];
  const exp = o["expiresAtUnixMs"];
  if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 0 || typeof exp !== "number" || !Number.isFinite(exp)) throw new ProtocolError("InvalidRequest", "malformed approval request");
  const managed = parseManaged(o);
  return {
    ...(managed !== undefined ? { managed } : {}),
    approvalId: str(o["approvalId"], 128), fingerprint: str(o["fingerprint"], 128), expiresAtUnixMs: exp, tool: str(o["tool"], 64), category: str(o["category"], 16),
    principal: str(o["principal"], 256), transport: str(o["transport"], 64), workspaceIdentity: str(o["workspaceIdentity"], 128), generation: gen, operationId: str(o["operationId"], 128),
    summary: summary as string[],
    subject: parseSubject(o["subject"]),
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
  private readonly waiting = new Map<number, { tool: string; principal: string; sinceUnixMs: number }>();
  /** Most recent decisions first (this window only; kept in memory, never persisted). */
  readonly history: { atUnixMs: number; tool: string; category: string; principal: string; result: "allowOnce" | "allowSession" | "deny" | "expired" | "refused" }[] = [];
  private listeners = new Set<() => void>();

  constructor(private readonly d: ApprovalDeps) {}

  get pending(): number {
    return this.count;
  }

  /** Requests currently waiting for the user (metadata only). */
  pendingList(): { tool: string; principal: string; sinceUnixMs: number }[] {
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

  /** Denies every request still pending (queued or on screen), e.g. when the workspace host disconnects or the lease is lost. */
  cancelAll(): void {
    for (const c of this.live) c.abort();
  }

  handle(payload: unknown): Promise<Record<string, unknown>> {
    const req = parseRequest(payload);
    const key = ++this.seq;
    const ac = new AbortController();
    this.live.add(ac);
    this.waiting.set(key, { tool: req.tool, principal: req.principal, sinceUnixMs: this.d.now() });
    this.bump(1);
    const run = this.chain.then(() => this.ask(req, ac.signal), () => this.ask(req, ac.signal));

    this.chain = run.catch(() => undefined);
    return run
      .then(
        (r) => { this.record(req, r["decision"] as "allowOnce" | "allowSession" | "deny"); return r; },
        (e: unknown) => { this.record(req, e instanceof Error && /expired/.test(e.message) ? "expired" : "refused"); throw e; },
      )
      .finally(() => { this.live.delete(ac); this.waiting.delete(key); this.bump(-1); });
  }

  private check(req: ApprovalRequest): void {
    const denied = (m: string): ProtocolError => new ProtocolError("ApprovalDenied", m);
    if (this.d.now() >= req.expiresAtUnixMs) throw denied("the approval request expired");
    const l = this.d.lease();
    if (!l || l.generation !== req.generation || l.workspaceIdentity !== req.workspaceIdentity) throw denied("the request belongs to a workspace that is no longer active in this window");
  }

  private async ask(req: ApprovalRequest, signal: AbortSignal): Promise<Record<string, unknown>> {
    const cancelled = (): ProtocolError => new ProtocolError("ApprovalDenied", "the approval request was cancelled");
    if (signal.aborted) throw cancelled();
    this.check(req);
    if (!(await this.d.trusted())) throw new ProtocolError("UntrustedWorkspace", "this workspace is not trusted; commands and edits are disabled");
    if (signal.aborted) throw cancelled();
    this.check(req); // the queue may have made us wait
    const decision = await this.d.prompt(req, signal);
    if (signal.aborted) throw cancelled(); // the host disconnected or the lease was lost while the surface was open
    try {
      this.check(req); // expiry or a handoff while the dialog was open invalidates the answer
    } catch (e) {
      this.d.log(`approval ${req.approvalId.slice(0, 8)} answered too late`);
      throw e;
    }
    return { approvalId: req.approvalId, fingerprint: req.fingerprint, decision };
  }
}

/** Text of the native prompt: everything the user needs to judge the action. */
export function describe(req: ApprovalRequest, where: { workspace: string; remote: string }, subjectText?: string): { title: string; detail: string } {
  const detail = [
    tr("Action: {0} ({1})", req.tool, req.category),
    tr("Requested by: {0} via {1}", req.principal, req.transport),
    tr("Workspace: {0} — {1}", where.workspace, where.remote),
    "",
    ...req.summary,
    ...(subjectText !== undefined ? ["", subjectText.slice(0, 6000)] : []),
    "",
    tr("Request ID: {0}", req.fingerprint.slice(0, 12)),
  ].join("\n");
  return { title: req.category === "execute" ? tr("CodeMCP wants to run a command") : tr("CodeMCP wants to change files"), detail };
}
