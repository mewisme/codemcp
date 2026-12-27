// What the approval page cannot know itself, answered by the workspace host that will run the approved call (it may be a remote
// host): the shell commands really run in, and the before/after documents of a stored edit proposal, exactly as `edit_apply`
// would produce them. User-facing only; no MCP caller can reach it.
import { ProtocolError } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import { applyOffsets, snapshot } from "./edit.js";
import { revisionOf } from "./files.js";
import { commandShell } from "./runner.js";

/** Before and after documents of all files together must fit one bridge frame; beyond that only the complete patch is offered. */
const MAX_FILES_BYTES = 640 * 1024;

export async function approvalPreview(c: ToolCtx, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const kind = p["kind"];
  // Folder names, in index order, so the page can name a folder rather than number it; one folder needs no name.
  const roots = c.roots.length > 1 ? { roots: c.roots.map((r) => r.name) } : {};
  if (kind === "shell") {
    const s = commandShell();
    return { shell: { family: s.family, name: s.name }, ...roots };
  }
  const id = p["id"];
  if (kind !== "proposal" || typeof id !== "string" || id.length === 0 || id.length > 128) throw new ProtocolError("InvalidRequest", "invalid inspection request");
  const prop = c.proposals.peek(id);
  if (prop === undefined) throw new ProtocolError("InvalidRequest", "no such proposal (it may have expired or the workspace changed)");
  const files: { path: string; root: number; before: string; after: string }[] = [];
  let bytes = 0;
  for (const f of prop.files) {
    // The before document is the text the proposal was computed from; if the file moved on, the proposal is stale and no
    // document is offered (the page already refuses Allow for a stale subject).
    const now = await snapshot(c, f.uri).catch(() => undefined);
    if (now === undefined || now.revision !== f.revision) return { files: [], filesNote: "The files changed since the proposal was made, so no before and after documents are offered." };
    const after = applyOffsets(now.text, f.edits);
    if (revisionOf(new TextEncoder().encode(after)) !== f.newRevision) return { files: [], filesNote: "The result of the proposal could not be verified, so no before and after documents are offered." };
    bytes += Buffer.byteLength(now.text, "utf8") + Buffer.byteLength(after, "utf8");
    if (bytes > MAX_FILES_BYTES) return { files: [], filesNote: "The files are too large to offer as before and after documents; the complete patch is the exact change." };
    files.push({ path: f.rel, root: f.root, before: now.text, after });
  }
  return { files, ...roots };
}
