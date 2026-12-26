// A bundle is data: a few definition files and server definitions. Applying one is previewed first, then written all or
// nothing: every target is checked against the revision the preview showed, and a failure puts back what was there.
// Nothing in a bundle is run, and its servers still need the owner's trust. Free of `vscode`.
import { promises as fsp } from "node:fs";
import { dirname, join, sep } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { isInside } from "../workspace/fsguard.js";
import { atomicWrite } from "../workspace/capabilities/atomic.js";
import { editMcpText, type EditTarget } from "../workspace/capabilities/edit.js";
import { MAX_FILE_BYTES, PROJECT_LAYOUT } from "../workspace/capabilities/layout.js";
import { caseInsensitiveFs, digestOf, readContained } from "../workspace/capabilities/read.js";
import { plaintextSecrets } from "../workspace/capabilities/secrets.js";
import { isObject, SERVER_ID } from "./capabilities-model.js";
import { plain } from "./presentation/copy.js";

export const MAX_BUNDLE_BYTES = 64 * 1024;
const MAX_FILES = 64;
/** The definition files a bundle may carry: never a server list, settings, a lockfile or another bundle. */
const ALLOWED = /^(?:(?:rules|prompts)\/[a-z0-9][a-z0-9-]{0,47}\.md|(?:agents|tools|workflows|profiles)\/[a-z0-9][a-z0-9-]{0,47}\.json)$/;
const bad = (message: string): ProtocolError => new ProtocolError("InvalidRequest", message);

export interface Bundle {
  description: string;
  version: string;
  license: string;
  files: { path: string; content: string }[];
  servers: Record<string, Record<string, unknown>>;
  requires: string[];
  /** Digest of the bundle text itself. */
  digest: string;
}

export function parseBundle(text: string): Bundle {
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) throw bad("the bundle is too large");
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw bad("the bundle is not valid JSON");
  }
  if (!isObject(doc) || doc["schemaVersion"] !== 1) throw bad("the bundle is not a schemaVersion 1 document");
  const known = ["schemaVersion", "name", "enabled", "description", "version", "license", "files", "servers", "requires", "digest"];
  const extra = Object.keys(doc).find((k) => !known.includes(k));
  if (extra !== undefined) throw bad(`the bundle has an unknown field ${plain(extra, 40)}`);
  const { description, version, license, files, servers = {}, requires = [] } = doc;
  if (typeof description !== "string" || typeof version !== "string" || typeof license !== "string") throw bad("the bundle needs a description, a version and a license");
  if (!Array.isArray(files) || files.length > MAX_FILES || !isObject(servers) || !Array.isArray(requires)) throw bad("the bundle has a malformed files, servers or requires field");
  const seen = new Set<string>();
  const list = files.map((f) => {
    if (!isObject(f) || typeof f["path"] !== "string" || typeof f["content"] !== "string" || !ALLOWED.test(f["path"])) throw bad("a bundle file is not a definition file CodeMCP may write");
    if (seen.has(f["path"])) throw bad("the bundle names a file twice");
    seen.add(f["path"]);
    return { path: f["path"], content: f["content"] };
  });
  for (const [id, spec] of Object.entries(servers)) {
    if (!SERVER_ID.test(id) || !isObject(spec)) throw bad("a bundle server is not a server definition");
    if (plaintextSecrets(spec).length > 0) throw bad(`the server ${id} of the bundle holds a plaintext secret`);
  }
  return {
    description: plain(description, 300),
    version: plain(version, 40),
    license: plain(license, 100),
    files: list,
    servers: servers as Bundle["servers"],
    requires: requires.map((r) => plain(String(r), 100)).slice(0, 32),
    digest: digestOf(text),
  };
}

export type ChangeKind = "new" | "replace" | "same";
export interface PlannedWrite { path: string; relative: string; before: string | null; after: string; change: ChangeKind }
export interface BundlePlan { bundle: Bundle; target: EditTarget; writes: PlannedWrite[] }

const dirOf = (target: EditTarget): string => (target.scope === "global" ? target.base : join(target.base, PROJECT_LAYOUT.find((l) => l.scope === target.scope)!.dir));

/** The text on disk (null when there is none). Refuses anything a link moves outside the base. */
async function current(target: EditTarget, relative: string): Promise<string | null> {
  const base = await fsp.realpath(target.base).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT" && target.scope === "global") return undefined;
    throw e;
  });
  if (base === undefined) return null;
  const segs = [...(target.scope === "global" ? [] : [PROJECT_LAYOUT.find((l) => l.scope === target.scope)!.dir]), ...relative.split("/")];
  // The deepest directory that exists must still be inside the base: a link there would move the write.
  for (let depth = segs.length - 1; depth > 0; depth--) {
    const real = await fsp.realpath(join(base, ...segs.slice(0, depth))).catch(() => undefined);
    if (real === undefined) continue;
    if (!isInside(base, real, caseInsensitiveFs, sep)) throw bad("a target directory resolves outside its root");
    break;
  }
  const read = await readContained(base, segs);
  if (read.kind === "missing") return null;
  if (read.kind === "problem") throw bad(`${relative} ${read.message}`);
  const stat = await fsp.lstat(join(base, ...segs));
  if (!stat.isFile()) throw bad(`${relative} is not a regular file`);
  return read.text;
}

async function planned(target: EditTarget, relative: string, after: (before: string | null) => string): Promise<PlannedWrite> {
  const before = await current(target, relative);
  const next = after(before);
  if (Buffer.byteLength(next) > MAX_FILE_BYTES) throw bad(`${relative} would become too large`);
  return { path: join(dirOf(target), ...relative.split("/")), relative, before, after: next, change: before === null ? "new" : before === next ? "same" : "replace" };
}

export async function planBundle(bundle: Bundle, target: EditTarget): Promise<BundlePlan> {
  const writes: PlannedWrite[] = [];
  for (const file of bundle.files) writes.push(await planned(target, file.path, () => file.content));
  const servers = Object.entries(bundle.servers);
  if (servers.length > 0) writes.push(await planned(target, "mcp.json", (before) => servers.reduce<string | null>((text, [id, server]) => editMcpText(text, { kind: "upsert", id, server }), before)!));
  return { bundle, target, writes };
}

export interface ApplyOptions {
  isDirty?: (path: string) => boolean;
  /** Digests of the applied servers as the gateway resolved them, once the files are written; they go into the lockfile. */
  lockDigests?: () => Promise<Map<string, string>>;
}

const conflict = (relative: string): ProtocolError => new ProtocolError("Conflict", `${relative} changed since the preview; nothing was applied`);

async function put(write: PlannedWrite, mode: number): Promise<void> {
  await fsp.mkdir(dirname(write.path), { recursive: true });
  await atomicWrite(write.path, write.after, {
    mode,
    create: write.before === null,
    check: async () => {
      const now = await fsp.readFile(write.path, "utf8").catch(() => null);
      // `before` was read without a byte order mark.
      if ((now?.replace(/^\uFEFF/, "") ?? null) !== write.before) throw conflict(write.relative);
    },
  }).catch((e: NodeJS.ErrnoException) => {
    throw e.code === "EEXIST" ? conflict(write.relative) : e;
  });
}

async function restore(write: PlannedWrite): Promise<void> {
  if (write.before === null) await fsp.rm(write.path, { force: true });
  else await atomicWrite(write.path, write.before, { mode: 0o666 });
}

const lockText = (before: string | null, scope: EditTarget["scope"], digests: Map<string, string>): string => {
  let doc: unknown = { schemaVersion: 1, protocol: "2026-07-28", entries: {} };
  if (before !== null) {
    try {
      doc = JSON.parse(before.replace(/^\uFEFF/, ""));
    } catch {
      throw bad("capabilities.lock.json is not valid JSON; fix it first");
    }
  }
  if (!isObject(doc) || !isObject(doc["entries"])) throw bad("capabilities.lock.json is not a lockfile");
  const entries = { ...doc["entries"] };
  for (const [id, definitionDigest] of digests) entries[`mcpServer:${id}`] = { definitionDigest, source: scope };
  const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ entries: sorted, protocol: doc["protocol"], schemaVersion: doc["schemaVersion"] }, null, 2)}\n`;
};

/** Writes the plan. Every revision is checked before the first write; any later failure restores what was written. */
export async function applyBundle(plan: BundlePlan, o: ApplyOptions = {}): Promise<number> {
  const writes = plan.writes.filter((w) => w.change !== "same");
  for (const w of writes) {
    if ((await current(plan.target, w.relative)) !== w.before) throw conflict(w.relative);
    if (o.isDirty?.(w.path) === true) throw new ProtocolError("Conflict", `${w.relative} has unsaved changes in the editor; save or revert them first`);
  }
  const done: PlannedWrite[] = [];
  try {
    for (const w of writes) {
      await put(w, plan.target.scope === "global" ? 0o600 : 0o666);
      done.push(w);
    }
    if (o.lockDigests && Object.keys(plan.bundle.servers).length > 0) {
      const digests = await o.lockDigests();
      if (digests.size > 0) {
        const lock = await planned(plan.target, "capabilities.lock.json", (before) => lockText(before, plan.target.scope, digests));
        if (lock.change !== "same") {
          await put(lock, plan.target.scope === "global" ? 0o600 : 0o666);
          done.push(lock);
        }
      }
    }
  } catch (e) {
    const failed: string[] = [];
    for (const w of done.reverse()) await restore(w).catch(() => failed.push(w.relative));
    if (failed.length > 0) throw new ProtocolError("Internal", `the bundle was not applied and these files could not be restored: ${failed.join(", ")}`);
    throw e;
  }
  return done.length;
}
