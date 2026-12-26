// Editing one `mcp.json` with a revision check. Everything the edit does not name is kept, and a stale revision is a
// `Conflict`, never an overwrite.
import { promises as fsp } from "node:fs";
import { join, sep } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { isInside } from "../fsguard.js";
import { atomicWrite } from "./atomic.js";
import { MAX_FILE_BYTES, PROJECT_LAYOUT, type ConfigScope } from "./layout.js";
import { caseInsensitiveFs, digestOf } from "./read.js";
import { plaintextSecrets } from "./secrets.js";

export type ServerEdit =
  | { kind: "upsert"; id: string; server: Record<string, unknown> }
  | { kind: "remove" | "disable" | "enable"; id: string };

export interface EditTarget {
  scope: ConfigScope;
  /** The workspace root, or the global configuration directory. */
  base: string;
}

export interface McpFile {
  path: string;
  /** Null when the file does not exist. */
  text: string | null;
  revision: string | null;
}

const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_SERVERS = 256;
const bad = (message: string): ProtocolError => new ProtocolError("InvalidRequest", message);
const conflict = (): ProtocolError => new ProtocolError("Conflict", "mcp.json changed since it was read; review the current file and try again");

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when an object of already-valid JSON text names a key twice (`JSON.parse` would silently drop one of them). */
function hasDuplicateKeys(json: string): boolean {
  const open: (Set<string> | null)[] = [];
  let last: string | undefined;
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (token === "{") open.push(new Set());
    else if (token === "[") open.push(null);
    else if (token === "}" || token === "]") open.pop();
    else if (token === ":") {
      const keys = open.at(-1);
      if (keys && last !== undefined) {
        const key = JSON.parse(last) as string;
        if (keys.has(key)) return true;
        keys.add(key);
      }
    }
    last = token.startsWith('"') ? token : undefined;
  }
  return false;
}

/** The new text of `mcp.json` (`text` itself when the edit changes nothing). */
export function editMcpText(text: string | null, edit: ServerEdit): string {
  if (!SERVER_ID.test(edit.id)) throw bad("a server id is 1-32 lowercase letters, digits and hyphens and does not start with a hyphen");
  const bom = text?.startsWith("\uFEFF") === true ? "\uFEFF" : "";
  const source = text?.slice(bom.length) ?? null;
  let doc: unknown = { schemaVersion: 1, servers: {} };
  if (source !== null) {
    try {
      doc = JSON.parse(source);
    } catch {
      throw bad("mcp.json is not valid JSON; fix it in the editor first");
    }
    if (hasDuplicateKeys(source)) throw bad("mcp.json has duplicate keys; fix it in the editor first");
  }
  if (!isObject(doc) || doc["schemaVersion"] !== 1) throw bad("mcp.json is not a schemaVersion 1 document");
  const servers = doc["servers"] ?? {};
  const disabled = doc["disabledServers"] ?? [];
  if (!isObject(servers) || !Array.isArray(disabled) || !disabled.every((d) => typeof d === "string")) throw bad("mcp.json has a malformed servers or disabledServers field");

  const before = JSON.stringify(doc);
  const { id } = edit;
  const current = Object.hasOwn(servers, id) ? servers[id] : undefined;
  const without = (disabled as string[]).filter((d) => d !== id);
  const setServer = (server: unknown): void => {
    servers[id] = server;
    doc["servers"] = servers;
  };
  const setDisabled = (list: string[]): void => {
    if (list.length === disabled.length && list.every((d, i) => d === disabled[i])) return;
    if (list.length > 0 || doc["disabledServers"] !== undefined) doc["disabledServers"] = list;
  };

  switch (edit.kind) {
    case "upsert": {
      const secrets = plaintextSecrets(edit.server);
      if (secrets.length > 0) throw bad(`the definition holds plaintext secrets (${secrets.join(", ")}); use a credential reference`);
      if (current === undefined && Object.keys(servers).length >= MAX_SERVERS) throw bad(`mcp.json already holds ${MAX_SERVERS} servers`);
      setServer(edit.server);
      if (edit.server["enabled"] !== false) setDisabled(without);
      break;
    }
    case "remove":
      if (current === undefined && without.length === disabled.length) throw bad(`this file does not mention the server ${id}`);
      delete servers[id];
      setDisabled(without);
      break;
    case "disable":
      // The tombstone beats lower scopes; a definition in this same file must agree with it.
      if (!(disabled as string[]).includes(id)) setDisabled([...(disabled as string[]), id]);
      if (isObject(current) && current["enabled"] !== false) setServer({ ...current, enabled: false });
      break;
    case "enable":
      setDisabled(without);
      if (isObject(current) && current["enabled"] === false) setServer({ ...current, enabled: true });
      break;
  }
  if (text !== null && JSON.stringify(doc) === before) return text;

  const eol = source?.includes("\r\n") === true ? "\r\n" : "\n";
  const indent = /\n([ \t]+)\S/.exec(source ?? "")?.[1] ?? 2;
  const end = source === null || source.endsWith("\n") ? "\n" : "";
  return bom + (JSON.stringify(doc, null, indent) + end).replace(/\n/g, eol);
}

/** The directory holding the target file, refusing one that a link moves outside the root. */
async function configDir(target: EditTarget, create: boolean): Promise<string> {
  const dir = target.scope === "global" ? target.base : join(target.base, PROJECT_LAYOUT.find((l) => l.scope === target.scope)!.dir);
  if (create) await fsp.mkdir(dir, { recursive: true, mode: target.scope === "global" ? 0o700 : 0o777 });
  if (target.scope !== "global") {
    let real: string | undefined;
    try {
      real = await fsp.realpath(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (real !== undefined && !isInside(await fsp.realpath(target.base), real, caseInsensitiveFs, sep)) throw bad("the configuration directory resolves outside the workspace root");
  }
  return dir;
}

async function readAt(path: string): Promise<McpFile> {
  let st;
  try {
    st = await fsp.lstat(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { path, text: null, revision: null };
    throw e;
  }
  // Renaming over a link would replace the link, not the file it names.
  if (!st.isFile()) throw bad("mcp.json is not a regular file");
  if (st.size > MAX_FILE_BYTES) throw bad("mcp.json is too large");
  const bytes = await fsp.readFile(path);
  return { path, text: bytes.toString("utf8"), revision: digestOf(bytes) };
}

/** The file as it is on disk, with the revision an edit of it must name. */
export async function readMcpFile(target: EditTarget): Promise<McpFile> {
  return readAt(join(await configDir(target, false), "mcp.json"));
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Applies `edit` if the file still has `expectedRevision` (null: must not exist yet). `isDirty` reports an unsaved
 * editor buffer, which is a conflict as well.
 */
export async function applyServerEdit(target: EditTarget, edit: ServerEdit, expectedRevision: string | null, o: { isDirty?: (path: string) => boolean } = {}): Promise<McpFile> {
  const run = async (): Promise<McpFile> => {
    const file = await readMcpFile(target);
    if (file.revision !== expectedRevision) throw conflict();
    const next = editMcpText(file.text, edit);
    if (next === file.text) return file;
    if (Buffer.byteLength(next) > MAX_FILE_BYTES) throw bad("mcp.json would become too large");
    if (o.isDirty?.(file.path) === true) throw new ProtocolError("Conflict", "mcp.json has unsaved changes in the editor; save or revert them first");
    await configDir(target, true);
    const create = file.text === null;
    const mode = create ? (target.scope === "global" ? 0o600 : 0o666) : (await fsp.stat(file.path)).mode & 0o777;
    try {
      await atomicWrite(file.path, next, {
        mode,
        create,
        check: async () => {
          if ((await readAt(file.path)).revision !== expectedRevision) throw conflict();
        },
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw conflict();
      throw e;
    }
    return { path: file.path, text: next, revision: digestOf(next) };
  };
  const key = `${target.scope}\0${target.base}`;
  const result = (queues.get(key) ?? Promise.resolve()).then(run, run);
  const settled = result.catch(() => undefined).finally(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  queues.set(key, settled);
  return result;
}
