import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { proposalFromEdits, snapshot } from "./edit.js";
import type { FileEdit } from "./editor-api.js";
import type { ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import { runGitRaw } from "./git.js";

/** What the engine reports about a finished isolated agent (`integration_info`). */
interface IntegrationInfo {
  agentId: string;
  path: string;
  rootIndex: number;
  baselineTree: string;
  changes: { files: { path: string; status: string; binary: boolean }[]; truncated?: boolean; total?: number };
}

const isInfo = (v: Record<string, unknown>): v is Record<string, unknown> & IntegrationInfo =>
  typeof v["path"] === "string" && typeof v["rootIndex"] === "number" && typeof v["baselineTree"] === "string" && typeof v["changes"] === "object" && v["changes"] !== null;

const FATAL = new TextDecoder("utf-8", { fatal: true });

function decode(bytes: Uint8Array): string | undefined {
  try {
    return FATAL.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Turns an isolated agent's changes into an edit proposal. Only modified text files are integrated, and only when the
 * workspace file still equals what the agent started from; anything else is reported for manual handling. The copy is
 * released by `markIntegrated` once the proposal has been applied and saved.
 */
export async function integrateAgent(c: ToolCtx, env: ExecutionEnvelope, raw: Record<string, unknown>, markIntegrated: () => void): Promise<ToolResult> {
  if (!isInfo(raw)) throw new ProtocolError("Internal", "the agent engine returned an unexpected integration record");
  const root = c.roots[raw.rootIndex];
  if (!root) throw new ProtocolError("Conflict", "the workspace is not active");
  const wt = resolve(raw.path);
  const edits: FileEdit[] = [];
  const manual: { path: string; reason: string }[] = [];
  const already: string[] = [];
  const conflicts: { path: string; reason: string }[] = [];
  for (const f of raw.changes.files) {
    const rel = f.path;
    const parts = rel.split("/");
    if (rel.startsWith("/") || parts.some((p) => p === ".." || p === "") || isSensitivePath(splitRelative(rel))) {
      manual.push({ path: rel, reason: "path is not eligible for integration" });
      continue;
    }
    if (f.status !== "M" || f.binary) {
      manual.push({ path: rel, reason: f.binary ? "binary file" : f.status === "A" ? "added file" : f.status === "D" ? "deleted file" : `status ${f.status}` });
      continue;
    }
    const childAbs = resolve(join(wt, ...parts));
    if (!childAbs.startsWith(wt + sep)) {
      manual.push({ path: rel, reason: "path is not eligible for integration" });
      continue;
    }
    const child = decode(await readFile(childAbs).catch(() => new Uint8Array()));
    const base = await runGitRaw(["show", `${raw.baselineTree}:${rel}`], wt, c.signal);
    const baseText = base.code === 0 ? decode(base.stdout) : undefined;
    if (child === undefined || baseText === undefined) {
      manual.push({ path: rel, reason: "not valid UTF-8 text" });
      continue;
    }
    const uri = `${root.uri.replace(/\/+$/, "")}/${parts.map(encodeURIComponent).join("/")}`;
    const now = await snapshot(c, uri).catch(() => undefined);
    if (!now) {
      conflicts.push({ path: rel, reason: "the file no longer exists in the workspace" });
      continue;
    }
    if (now.text === child) {
      already.push(rel);
    } else if (now.text !== baseText) {
      conflicts.push({ path: rel, reason: "the workspace file changed since the agent started" });
    } else {
      edits.push({ uri, edits: [{ start: 0, end: now.text.length, newText: child }] });
    }
  }
  const summary = { agentId: raw.agentId, manual, conflicts, alreadyApplied: already, truncated: raw.changes.truncated === true };
  if (edits.length === 0) {
    const why = manual.length + conflicts.length === 0 ? "the workspace already contains every change" : "nothing can be integrated automatically";
    throw new ProtocolError("Conflict", `${why}: ${JSON.stringify(summary)}`);
  }
  const r = await proposalFromEdits(c, env, "agent-integration", edits, (saved) => {
    if (!saved || manual.length + conflicts.length > 0 || summary.truncated) return "The isolated copy is kept: save the files and integrate the rest by hand, then discard it with agent_discard.";
    markIntegrated();
    return "The isolated copy was released.";
  });
  return { ...r, structuredContent: { ...r.structuredContent, integration: summary } };
}
