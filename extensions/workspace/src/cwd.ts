import { fileURLToPath } from "node:url";
import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import { resolveTarget, type FileAccess } from "./files.js";

/** Filesystem path of a root that lives on a real file system. */
export function rootFsPath(roots: WorkspaceRoot[], index: number): string {
  const r = roots[index];
  if (!r) throw new ProtocolError("InvalidRequest", `no workspace root at index ${index}`);
  if (r.scheme !== "file") throw new ProtocolError("UnsupportedCapability", "this tool needs a root on a real file system");
  return fileURLToPath(r.uri);
}

/** Working directory for a command: the root, or a directory inside it (symlinks cannot leave the root). */
export async function resolveCwd(files: FileAccess, roots: WorkspaceRoot[], rootIndex: number, rel: string | undefined): Promise<{ cwd: string; rel: string }> {
  let cwdRel = "";
  if (rel !== undefined && rel !== "" && rel !== ".") {
    const t = await resolveTarget(files, roots, rel, rootIndex, true);
    const st = await files.stat(t.uri);
    if (st.kind !== "directory") throw new ProtocolError("InvalidRequest", "cwd is not a directory");
    cwdRel = t.rel;
  }
  const base = rootFsPath(roots, rootIndex);
  return { cwd: cwdRel === "" ? base : `${base}/${cwdRel}`, rel: cwdRel === "" ? "." : cwdRel };
}
