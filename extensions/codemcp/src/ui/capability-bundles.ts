// A bundle is data: a few definition files and server definitions. Applying one is previewed first, then written all or
// nothing: every target is checked against the revision the preview showed, and a failure puts back what was there.
// Nothing in a bundle is run, and its servers still need the owner's trust. Free of `vscode`.
import { promises as fsp } from "node:fs";
import { dirname, join, sep } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { isInside } from "../workspace/fsguard.js";
import { atomicWrite } from "../workspace/capabilities/atomic.js";
import { editMcpText, type EditTarget } from "../workspace/capabilities/edit.js";
import { MAX_FILE_BYTES, PROJECT_LAYOUT } from "../workspace/capabilities/layout.js";
import { caseInsensitiveFs, digestOf, readContained } from "../workspace/capabilities/read.js";
import { plaintextSecrets } from "../workspace/capabilities/secrets.js";
import { BUNDLE_KEY, DEFINITION_NAME, isObject, SERVER_ID, type CapBundle } from "./capabilities-model.js";
import { plain } from "./presentation/copy.js";

export const MAX_BUNDLE_BYTES = 64 * 1024;
const MAX_FILES = 64;
/** The definition files a bundle may carry: never a server list, settings, a lockfile or another bundle. */
const ALLOWED = /^(?:(?:rules|prompts)\/[a-z0-9][a-z0-9-]{0,47}\.md|(?:agents|tools|workflows|profiles|plugins)\/[a-z0-9][a-z0-9-]{0,47}\.json)$/;
const bad = (message: string): ProtocolError => new ProtocolError("InvalidRequest", message);

export interface Bundle {
  /** What its lockfile entry is called. */
  name: string;
  description: string;
  version: string;
  license: string;
  files: { path: string; content: string }[];
  servers: Record<string, Record<string, unknown>>;
  requires: string[];
  /** Digest of the bundle text itself. */
  digest: string;
}

/** The text the gateway digests (`capability-config` `canonical_json`): compact, keys in the order of their UTF-8 bytes. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!isObject(value)) return JSON.stringify(value);
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

/** `fallbackName` names a bundle that does not name itself (its file). */
export function parseBundle(text: string, fallbackName = "bundle"): Bundle {
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) throw bad(t("capabilities.bundle.too_large"));
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw bad(t("capabilities.bundle.error.not_json"));
  }
  if (!isObject(doc) || doc["schemaVersion"] !== 1) throw bad(t("capabilities.bundle.error.version"));
  const known = ["$schema", "schemaVersion", "name", "enabled", "description", "version", "license", "files", "servers", "requires", "digest"];
  const extra = Object.keys(doc).find((k) => !known.includes(k));
  if (extra !== undefined) throw bad(t("capabilities.bundle.error.unknown_field", { field: plain(extra, 40) }));
  const { digest: claimed, ...unsigned } = doc;
  if (Object.hasOwn(doc, "digest") && claimed !== digestOf(canonical(unsigned))) throw bad(t("capabilities.bundle.error.digest"));
  const { name = fallbackName, description, version, license, files, servers = {}, requires = [] } = doc;
  if (typeof name !== "string" || !DEFINITION_NAME.test(name)) throw bad(t("capabilities.bundle.error.name"));
  if (typeof description !== "string" || typeof version !== "string" || typeof license !== "string") throw bad(t("capabilities.bundle.error.facts"));
  if (!Array.isArray(files) || files.length > MAX_FILES || !isObject(servers) || !Array.isArray(requires)) throw bad(t("capabilities.bundle.error.lists"));
  const seen = new Set<string>();
  const list = files.map((f) => {
    if (!isObject(f) || typeof f["path"] !== "string" || typeof f["content"] !== "string" || !ALLOWED.test(f["path"])) throw bad(t("capabilities.bundle.error.file"));
    if (seen.has(f["path"])) throw bad(t("capabilities.bundle.error.file_twice", { path: f["path"] }));
    seen.add(f["path"]);
    return { path: f["path"], content: f["content"] };
  });
  for (const [id, spec] of Object.entries(servers)) {
    if (!SERVER_ID.test(id) || !isObject(spec)) throw bad(t("capabilities.bundle.error.server"));
    if (plaintextSecrets(spec).length > 0) throw bad(t("capabilities.bundle.error.secret", { server: id }));
  }
  return {
    name,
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
    if (!isInside(base, real, caseInsensitiveFs, sep)) throw bad(t("capabilities.bundle.error.outside", { path: relative }));
    break;
  }
  const read = await readContained(base, segs);
  if (read.kind === "missing") return null;
  if (read.kind === "problem") throw bad(read.code === "escapesRoot" ? t("capabilities.bundle.error.outside", { path: relative }) : t("capabilities.bundle.error.unreadable", { path: relative }));
  const stat = await fsp.lstat(join(base, ...segs));
  if (!stat.isFile()) throw bad(t("capabilities.bundle.error.unreadable", { path: relative }));
  return read.text;
}

async function planned(target: EditTarget, relative: string, after: (before: string | null) => string): Promise<PlannedWrite> {
  const before = await current(target, relative);
  const next = after(before);
  if (Buffer.byteLength(next) > MAX_FILE_BYTES) throw bad(t("capabilities.bundle.error.target_too_large", { path: relative }));
  return { path: join(dirOf(target), ...relative.split("/")), relative, before, after: next, change: before === null ? "new" : before === next ? "same" : "replace" };
}

/** `mcp.json` with the servers of the bundle in it. */
function withServers(before: string | null, servers: [string, Record<string, unknown>][]): string {
  try {
    return servers.reduce<string | null>((text, [id, server]) => editMcpText(text, { kind: "upsert", id, server }), before)!;
  } catch (e) {
    if (e instanceof ProtocolError) throw new ProtocolError(e.code, t("capabilities.bundle.error.mcp"));
    throw e;
  }
}

export async function planBundle(bundle: Bundle, target: EditTarget): Promise<BundlePlan> {
  const writes: PlannedWrite[] = [];
  for (const file of bundle.files) writes.push(await planned(target, file.path, () => file.content));
  const servers = Object.entries(bundle.servers);
  if (servers.length > 0) writes.push(await planned(target, "mcp.json", (before) => withServers(before, servers)));
  return { bundle, target, writes };
}

export interface ApplyOptions {
  isDirty?: (path: string) => boolean;
  /** Digests of the applied servers as the gateway resolved them, once the files are written; they go into the lockfile. */
  lockDigests?: () => Promise<Map<string, string>>;
}

const conflict = (relative: string): ProtocolError => new ProtocolError("Conflict", t("capabilities.bundle.error.changed", { path: relative }));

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

const LOCKFILE = "capabilities.lock.json";

/** The lockfile text after `edit` changed its entries; keys stay sorted. */
function lockText(before: string | null, edit: (entries: Record<string, unknown>) => void): string {
  let doc: unknown = { schemaVersion: 1, protocol: "2026-07-28", entries: {} };
  if (before !== null) {
    try {
      doc = JSON.parse(before.replace(/^\uFEFF/, ""));
    } catch {
      throw bad(t("capabilities.bundle.error.lockfile", { path: LOCKFILE }));
    }
  }
  if (!isObject(doc) || !isObject(doc["entries"])) throw bad(t("capabilities.bundle.error.lockfile", { path: LOCKFILE }));
  const entries = { ...doc["entries"] };
  edit(entries);
  const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ entries: sorted, protocol: doc["protocol"], schemaVersion: doc["schemaVersion"] }, null, 2)}\n`;
}

export const planLock = (target: EditTarget, edit: (entries: Record<string, unknown>) => void): Promise<PlannedWrite> => planned(target, LOCKFILE, (before) => lockText(before, edit));

const modeOf = (target: EditTarget): number => (target.scope === "global" ? 0o600 : 0o666);

/** Refuses a write whose file is not what was previewed, or is open with unsaved changes. */
async function ready(target: EditTarget, write: Pick<PlannedWrite, "path" | "relative"> & { before: string | null }, isDirty: ApplyOptions["isDirty"]): Promise<void> {
  if ((await current(target, write.relative)) !== write.before) throw conflict(write.relative);
  if (isDirty?.(write.path) === true) throw new ProtocolError("Conflict", t("capabilities.bundle.error.unsaved", { path: write.relative }));
}

/** Writes one previewed lockfile change, unless the file changed since. */
export async function writeLock(target: EditTarget, write: PlannedWrite, o: Pick<ApplyOptions, "isDirty"> = {}): Promise<void> {
  await ready(target, write, o.isDirty);
  await put(write, modeOf(target));
}

/** The files that bundle entries other than `key` list. */
function claimedByOthers(entries: Record<string, unknown>, key: string): Set<string> {
  return new Set(Object.entries(entries).flatMap(([k, entry]) => (k !== key && k.startsWith(BUNDLE_KEY) && isObject(entry) && isObject(entry["files"]) ? Object.keys(entry["files"]) : [])));
}

/** Writes the plan and records the bundle in the lockfile. Every revision is checked before the first write; any later failure restores what was written. */
export async function applyBundle(plan: BundlePlan, o: ApplyOptions = {}): Promise<number> {
  const writes = plan.writes.filter((w) => w.change !== "same");
  for (const w of writes) await ready(plan.target, w, o.isDirty);
  const done: PlannedWrite[] = [];
  try {
    for (const w of writes) {
      await put(w, modeOf(plan.target));
      done.push(w);
    }
    const { bundle, target } = plan;
    const digests = o.lockDigests && Object.keys(bundle.servers).length > 0 ? await o.lockDigests() : new Map<string, string>();
    if (digests.size > 0 || bundle.files.length > 0) {
      const lock = await planLock(target, (entries) => {
        for (const [id, definitionDigest] of digests) entries[`mcpServer:${id}`] = { definitionDigest, source: target.scope };
        if (bundle.files.length === 0) return;
        // Removal deletes what is recorded: a file the bundle created, one an earlier version of it recorded (kept in the
        // entry, so it can still be removed), or one another bundle holds too. A file that was already there is the owner's.
        const key = `${BUNDLE_KEY}${bundle.name}`;
        const old = isObject(entries[key]) && isObject(entries[key]["files"]) ? entries[key]["files"] : {};
        const shared = claimedByOthers(entries, key);
        const created = new Set(writes.filter((w) => w.change === "new").map((w) => w.relative));
        const own = bundle.files.filter((file) => created.has(file.path) || Object.hasOwn(old, file.path) || shared.has(file.path));
        entries[key] = { source: target.scope, files: { ...old, ...Object.fromEntries(own.map((file) => [file.path, digestOf(file.content)])) } };
      });
      if (lock.change !== "same") {
        await put(lock, modeOf(target));
        done.push(lock);
      }
    }
  } catch (e) {
    const failed: string[] = [];
    for (const w of done.reverse()) await restore(w).catch(() => failed.push(w.relative));
    if (failed.length > 0) throw new ProtocolError("Internal", t("capabilities.bundle.error.not_restored", { files: failed.join(", ") }));
    throw e;
  }
  return done.length;
}

/** What removing an installed bundle would do: only files that still are what the bundle wrote, and that no other bundle lists, are deleted. */
export interface RemovalPlan { name: string; target: EditTarget; lock: PlannedWrite; remove: { path: string; relative: string; before: string }[]; keep: string[]; shared: string[] }

export async function planRemoval(installed: CapBundle, target: EditTarget): Promise<RemovalPlan> {
  const remove: RemovalPlan["remove"] = [];
  const keep: string[] = [];
  const shared: string[] = [];
  let claimed = new Set<string>();
  const key = `${BUNDLE_KEY}${installed.name}`;
  const lock = await planLock(target, (entries) => {
    claimed = claimedByOthers(entries, key);
    delete entries[key];
  });
  for (const [relative, digest] of Object.entries(installed.files)) {
    if (!ALLOWED.test(relative)) throw bad(t("capabilities.bundle.error.lockfile", { path: LOCKFILE }));
    const before = await current(target, relative);
    if (before === null) continue;
    if (claimed.has(relative)) {
      shared.push(relative);
      continue;
    }
    const path = join(dirOf(target), ...relative.split("/"));
    // The digest is of the bytes on disk, so a byte order mark added since counts as a change.
    if (digestOf(await fsp.readFile(path, "utf8")) === digest) remove.push({ path, relative, before });
    else keep.push(relative);
  }
  return { name: installed.name, target, lock, remove, keep, shared };
}

/** Deletes the unchanged files, then forgets the bundle. A file that changed since the preview stops it before anything is deleted. */
export async function removeBundle(plan: RemovalPlan, o: Pick<ApplyOptions, "isDirty"> = {}): Promise<void> {
  const checked = [...plan.remove, plan.lock];
  for (const w of checked) await ready(plan.target, w, o.isDirty);
  const done: RemovalPlan["remove"] = [];
  try {
    for (const file of plan.remove) {
      await fsp.rm(file.path);
      done.push(file);
    }
    await put(plan.lock, modeOf(plan.target));
  } catch (e) {
    for (const file of done) await atomicWrite(file.path, file.before, { mode: modeOf(plan.target) }).catch(() => undefined);
    throw e;
  }
}
