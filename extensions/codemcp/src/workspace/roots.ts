import { createHash } from "node:crypto";
import { ProtocolError, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { folderBase } from "./fsguard.js";

const DRIVE = /^\/[A-Za-z]:/;

/** What identifies a folder across the two extension halves, whatever its position in the list. */
export function folderKey(root: Pick<WorkspaceRoot, "uri" | "scheme" | "authority">): string {
  const uri = /^([^:]+):(?:\/\/([^/?#]*))?([^?#]*)/.exec(root.uri);
  const scheme = root.scheme.toLowerCase();
  // The UI half sees a remote folder as `vscode-remote`, this host as `file`.
  const remote = scheme === "vscode-remote";
  const authority = remote ? "" : (root.authority || decodeURIComponent(uri?.[2] ?? "")).toLowerCase();
  let path = decodeURIComponent(uri?.[3] ?? "").replace(/\/+$/, "") || "/";
  if (DRIVE.test(path)) path = path.toLowerCase();
  return `${remote ? "file" : scheme}://${authority}${path}`;
}

/** Token of the ordered folder list; the same value as `topology_token` of the gateway's coordinator. */
export function topologyToken(roots: readonly WorkspaceRoot[]): string {
  return `t1:${createHash("sha256").update(roots.map(folderKey).join("\n")).digest("hex").slice(0, 32)}`;
}

/**
 * The fence against folder changes the gateway has not heard of yet: the call runs only when this host's folders are
 * the ones it was admitted against, so `args.root` still names the folder that was approved.
 */
export function assertRootBinding(env: ExecutionEnvelope, roots: readonly WorkspaceRoot[]): void {
  const bound = env.roots;
  if (bound === undefined ? roots.length <= 1 : bound.ids.length === roots.length && bound.topology === topologyToken(roots)) return;
  throw new ProtocolError("WorkspaceChanged", "the workspace folders changed since this call was created; call workspace_info");
}

/** Every folder containing `uri`, most specific (deepest) first: nested folders may both contain one file. */
export function containingRoots(roots: readonly WorkspaceRoot[], uri: string): { root: WorkspaceRoot; rel: string }[] {
  const found: { root: WorkspaceRoot; rel: string; depth: number }[] = [];
  for (const root of roots) {
    const base = folderBase(root.uri) + "/";
    if (!uri.startsWith(base)) continue;
    try {
      found.push({ root, rel: decodeURIComponent(uri.slice(base.length)), depth: base.length });
    } catch {
      // Not a decodable path: no folder claims it.
    }
  }
  return found.sort((a, b) => b.depth - a.depth);
}

/**
 * Where `uri` is: relative to the folder at index `preferred` (one the caller named) when it contains it, else by
 * inferred ownership, relative to the most specific folder containing it.
 */
export function relativeToRoot(roots: readonly WorkspaceRoot[], uri: string, preferred?: number): { root: number; path: string } | undefined {
  const owners = containingRoots(roots, uri);
  const best = owners.find((o) => o.root.index === preferred) ?? owners[0];
  return best && { root: best.root.index, path: best.rel };
}

/** The current index of a recorded folder; refuses when it is no longer open, so a record never moves to another folder. */
export function requireRootIndex(roots: readonly WorkspaceRoot[], uri: string): number {
  const index = rootIndexOf(roots, uri);
  if (index === undefined) throw new ProtocolError("WorkspaceChanged", "the workspace folder this was made for is no longer open; call workspace_info");
  return index;
}

/** The current index of the folder with this URI. Host-side records keep the URI, never the index. */
export function rootIndexOf(roots: readonly WorkspaceRoot[], uri: string): number | undefined {
  return roots.find((r) => r.uri === uri)?.index;
}
