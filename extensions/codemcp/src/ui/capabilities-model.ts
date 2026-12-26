// What the gateway says about capabilities (`capabilities.snapshot`, `capabilities.tools`), decoded. Everything is bounded and
// cleaned here: an entry that is not what the contract says is dropped and counted, and a text that could carry a credential
// (a URL's user, password or query, a secret argument) is masked before it can reach a page. Free of `vscode`.
import { secretArgs } from "../workspace/capabilities/secrets.js";
import { plain } from "./presentation/copy.js";

export const PROTOCOL_VERSION = "2026-07-28";

export const SCOPES = ["builtin", "global", "project", "projectLocal", "session"] as const;
export type CapScope = (typeof SCOPES)[number];
export const SERVER_STATES = ["effective", "disabled", "invalid"] as const;
export type CapState = (typeof SERVER_STATES)[number];
export const TRUST_STATES = ["trusted", "untrusted", "changed"] as const;
export type CapTrust = (typeof TRUST_STATES)[number];
export const HEALTH_STATES = ["stopped", "connecting", "ready", "degraded", "authRequired", "incompatible", "failed"] as const;
export type CapHealth = (typeof HEALTH_STATES)[number];
export const AUTH_TYPES = ["none", "bearer", "header", "env", "oauth"] as const;
export type CapAuthType = (typeof AUTH_TYPES)[number];
export const CREDENTIAL_STATES = ["none", "missing", "configured", "expired"] as const;
export const DEFINITION_KINDS = ["rule", "prompt", "agent", "tool", "workflow", "profile", "bundle"] as const;
export type CapKind = (typeof DEFINITION_KINDS)[number];

export interface CapSource { scope: CapScope; root?: number; path: string; pointer: string }

/**
 * Everything a trust decision covers, as the gateway resolved it (`servers[].review`). Kept complete: it is only for the
 * question, never for a page, and a part that cannot be kept whole drops the whole review, so trust is refused.
 */
export interface CapReview {
  argv?: string[];
  url?: string;
  env: [string, string][];
  auth: { type: string; name?: string; variable?: string; credentialRef?: string; clientId?: string; scopes?: string[] };
  toolCategories: [string, string][];
  cwd: string | null;
  runOn: string;
  timeoutMs: number | null;
  include: string[];
  exclude: string[];
}

export interface CapServer {
  id: string;
  alias: string;
  root?: number;
  scope: CapScope;
  state: CapState;
  trust: CapTrust;
  health: CapHealth;
  reason?: string;
  transport: "stdio" | "streamableHttp";
  /** Command line or URL, for reading only. */
  target: string;
  digest: string;
  source: CapSource;
  shadowed: CapSource[];
  auth: { type: CapAuthType; credential: (typeof CREDENTIAL_STATES)[number] };
  counts: { tools: number; resources: number; prompts: number };
  checkedAtUnixMs?: number;
  review?: CapReview;
}

export interface CapDefinition {
  kind: CapKind;
  name: string;
  exposed?: string;
  root?: number;
  scope: CapScope;
  state: CapState;
  digest: string;
  source: CapSource;
  shadowed: CapSource[];
  description: string;
  trust?: CapTrust;
}

export interface CapDiagnostic { severity: "error" | "warning" | "info"; code: string; message: string; path: string; pointer?: string }

export interface CapSnapshot {
  revision: string;
  servers: CapServer[];
  definitions: CapDefinition[];
  diagnostics: CapDiagnostic[];
  profile: { active?: string; available: string[] };
  /** Entries the gateway sent that could not be read. */
  dropped: number;
}

export interface CapTool { exposed: string; original: string; alias: string; description: string; category: string; schema: string; annotations: string }
export interface CapToolList { tools: CapTool[]; /** More exist than were read. */ partial: boolean }

export const MAX_SERVERS = 256;
const MAX_DEFINITIONS = 1024;
const MAX_DIAGNOSTICS = 200;
export const MAX_TOOLS = 2048;
const MAX_SCHEMA = 8000;

export const SERVER_ALIAS = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const DEFINITION_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const EXPOSED = /^[A-Za-z0-9_-]{1,64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const text = (v: unknown, max: number): string => (typeof v === "string" ? plain(v.slice(0, max * 4), max) : "");
const oneOf = <T extends string>(all: readonly T[], v: unknown): T | undefined => (all as readonly unknown[]).includes(v) ? (v as T) : undefined;
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const rootOf = (v: unknown): { root: number } | Record<string, never> => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 100 ? { root: v } : {});
const digestIn = (v: unknown): string => (typeof v === "string" && DIGEST.test(v) ? v : "");

/** A relative definition path (`.agents/mcp.json`, `rules/a.md`); anything that could leave its base is refused. */
export function relativePath(v: unknown): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== "string" || v.length === 0 || v.length > 200 || /[\\:\u0000-\u001f]/.test(v)) return undefined;
  return v.split("/").every((s) => s !== "" && s !== "." && s !== "..") ? v : undefined;
}

function source(v: unknown): CapSource | undefined {
  if (!isObject(v)) return undefined;
  const scope = oneOf(SCOPES, v["scope"]);
  const path = relativePath(v["path"]);
  if (!scope || path === undefined) return undefined;
  const pointer = typeof v["pointer"] === "string" && v["pointer"].length <= 200 ? v["pointer"] : "";
  return { scope, ...rootOf(v["root"]), path, pointer };
}
const sources = (v: unknown): CapSource[] => list(v, 8).flatMap((s) => source(s) ?? []);

const MASK = "•••";

/** The command line or URL as it may be shown: no URL user, password or query value, no secret argument. */
export function safeTarget(raw: string): string {
  const s = plain(raw.slice(0, 4000), 1000);
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const query = [...u.searchParams.keys()].map((k) => `${k}=${MASK}`).join("&");
      return `${u.protocol}//${u.host}${u.pathname}${query ? `?${query}` : ""}`;
    } catch {
      return MASK;
    }
  }
  const words = s.split(" ");
  for (const i of secretArgs(words)) words[i] = MASK;
  return words.join(" ");
}

const MAX_REVIEW = 256 * 1024;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const pairs = (v: unknown): v is [string, string][] => Array.isArray(v) && v.every((x) => strings(x) && x.length === 2);

function review(v: unknown): CapReview | undefined {
  if (!isObject(v) || JSON.stringify(v).length > MAX_REVIEW) return undefined;
  const { argv, url, env, auth, cwd, runOn, timeoutMs, tools } = v;
  const categories = isObject(v["toolCategories"]) ? Object.entries(v["toolCategories"]) : [];
  const names = isObject(tools) ? tools : {};
  const include = names["include"] ?? [];
  const exclude = names["exclude"] ?? [];
  const command = strings(argv) && argv.length > 0 ? argv : undefined;
  if ((command === undefined) === (typeof url !== "string") || !pairs(env ?? []) || !isObject(auth) || typeof auth["type"] !== "string" || !pairs(categories) || !strings(include) || !strings(exclude)) return undefined;
  const keys = ["name", "variable", "credentialRef", "clientId"] as const;
  const scopes = auth["scopes"];
  return {
    ...(command ? { argv: command } : { url: url as string }),
    env: (env ?? []) as [string, string][],
    auth: {
      type: auth["type"],
      ...Object.fromEntries(keys.flatMap((k) => (typeof auth[k] === "string" ? [[k, auth[k]]] : []))),
      ...(strings(scopes) ? { scopes } : {}),
    },
    toolCategories: categories,
    cwd: typeof cwd === "string" ? cwd : null,
    runOn: typeof runOn === "string" ? runOn : "workspace",
    timeoutMs: typeof timeoutMs === "number" ? timeoutMs : null,
    include,
    exclude,
  };
}

function server(v: unknown): CapServer | undefined {
  if (!isObject(v)) return undefined;
  const { id, alias, auth, counts } = v;
  const scope = oneOf(SCOPES, v["scope"]);
  const state = oneOf(SERVER_STATES, v["state"]);
  const trust = oneOf(TRUST_STATES, v["trust"]);
  const health = oneOf(HEALTH_STATES, v["health"]);
  const transport = oneOf(["stdio", "streamableHttp"] as const, v["transport"]);
  const from = source(v["source"]);
  if (typeof id !== "string" || !SERVER_ID.test(id) || typeof alias !== "string" || !SERVER_ALIAS.test(alias) || !scope || !state || !trust || !health || !transport || !from) return undefined;
  const a = isObject(auth) ? auth : {};
  const c = isObject(counts) ? counts : {};
  const reason = text(v["reason"], 300);
  const checked = v["checkedAtUnixMs"];
  const shown = review(v["review"]);
  return {
    ...(shown ? { review: shown } : {}),
    id, alias, ...rootOf(v["root"]), scope, state, trust, health,
    ...(reason ? { reason } : {}),
    transport,
    target: safeTarget(typeof v["target"] === "string" ? v["target"] : ""),
    digest: digestIn(v["digest"]),
    source: from,
    shadowed: sources(v["shadowed"]),
    auth: { type: oneOf(AUTH_TYPES, a["type"]) ?? "none", credential: oneOf(CREDENTIAL_STATES, a["credential"]) ?? "none" },
    counts: { tools: count(c["tools"]), resources: count(c["resources"]), prompts: count(c["prompts"]) },
    ...(typeof checked === "number" && Number.isSafeInteger(checked) && checked > 0 ? { checkedAtUnixMs: checked } : {}),
  };
}

function definition(v: unknown): CapDefinition | undefined {
  if (!isObject(v)) return undefined;
  const { name, exposed } = v;
  const kind = oneOf(DEFINITION_KINDS, v["kind"]);
  const scope = oneOf(SCOPES, v["scope"]);
  const state = oneOf(SERVER_STATES, v["state"]);
  const from = source(v["source"]);
  if (!kind || !scope || !state || !from || typeof name !== "string" || !DEFINITION_NAME.test(name)) return undefined;
  const trust = oneOf(TRUST_STATES, v["trust"]);
  return {
    kind, name,
    ...(typeof exposed === "string" && EXPOSED.test(exposed) ? { exposed } : {}),
    ...rootOf(v["root"]), scope, state,
    digest: digestIn(v["digest"]),
    source: from,
    shadowed: sources(v["shadowed"]),
    description: text(v["description"], 300),
    ...(trust ? { trust } : {}),
  };
}

function diagnostic(v: unknown): CapDiagnostic | undefined {
  if (!isObject(v)) return undefined;
  const severity = oneOf(["error", "warning", "info"] as const, v["severity"]);
  const message = text(v["message"], 300);
  if (!severity || !message) return undefined;
  const pointer = text(v["pointer"], 200);
  return { severity, code: text(v["code"], 60), message, path: text(v["path"], 200), ...(pointer ? { pointer } : {}) };
}

export function parseSnapshot(raw: unknown): CapSnapshot | undefined {
  if (!isObject(raw) || typeof raw["revision"] !== "string" || !Array.isArray(raw["servers"])) return undefined;
  let dropped = 0;
  const all = <T>(v: unknown, max: number, decode: (x: unknown) => T | undefined): T[] => {
    const items = list(v, max);
    const out = items.flatMap((x) => decode(x) ?? []);
    dropped += (Array.isArray(v) ? v.length : 0) - out.length;
    return out;
  };
  const servers = all(raw["servers"], MAX_SERVERS, server);
  const definitions = all(raw["definitions"], MAX_DEFINITIONS, definition);
  const diagnostics = all(raw["diagnostics"], MAX_DIAGNOSTICS, diagnostic);
  const p = isObject(raw["profile"]) ? raw["profile"] : {};
  const names = list(p["available"], 64).filter((n): n is string => typeof n === "string" && DEFINITION_NAME.test(n));
  const active = typeof p["active"] === "string" && DEFINITION_NAME.test(p["active"]) ? p["active"] : undefined;
  return { revision: text(raw["revision"], 100), servers, definitions, diagnostics, profile: { ...(active !== undefined ? { active } : {}), available: names }, dropped };
}

const pretty = (v: unknown): string => {
  if (!isObject(v)) return "";
  const s = JSON.stringify(v, null, 2);
  return s.length > MAX_SCHEMA ? `${s.slice(0, MAX_SCHEMA)}\n…` : s;
};

function tool(v: unknown): CapTool | undefined {
  if (!isObject(v)) return undefined;
  const { exposed, alias } = v;
  const original = text(v["original"], 128);
  if (typeof exposed !== "string" || !EXPOSED.test(exposed) || typeof alias !== "string" || !SERVER_ALIAS.test(alias) || !original) return undefined;
  return { exposed, original, alias, description: text(v["description"], 600), category: text(v["category"], 40), schema: pretty(v["inputSchema"]), annotations: pretty(v["annotations"]) };
}

/** One page of `capabilities.tools`. */
export function parseToolPage(raw: unknown): { tools: CapTool[]; nextCursor?: string } | undefined {
  if (!isObject(raw) || !Array.isArray(raw["tools"])) return undefined;
  const cursor = raw["nextCursor"];
  return { tools: list(raw["tools"], MAX_TOOLS).flatMap((t) => tool(t) ?? []), ...(typeof cursor === "string" && cursor.length > 0 && cursor.length <= 512 ? { nextCursor: cursor } : {}) };
}

/** Reads the tool pages the gateway offers, up to a bound; a page it cannot read is an error, not an empty list. */
export async function readTools(request: (method: string, payload: Record<string, unknown>) => Promise<unknown>, alias?: string): Promise<CapToolList | undefined> {
  const tools: CapTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 16; page++) {
    const next = parseToolPage(await request("capabilities.tools", { ...(alias !== undefined ? { alias } : {}), ...(cursor !== undefined ? { cursor } : {}) }));
    if (!next) return undefined;
    tools.push(...next.tools);
    cursor = next.nextCursor;
    if (cursor === undefined || tools.length >= MAX_TOOLS) break;
  }
  return { tools: tools.slice(0, MAX_TOOLS), partial: cursor !== undefined || tools.length > MAX_TOOLS };
}

/** One server entry of a `capabilities.lock.json`. */
export interface CapLock { scope: CapScope; root?: number; id: string; definitionDigest: string; package?: string }

const LOCK_PATHS: Record<string, CapScope> = { "capabilities.lock.json": "global", ".agents/capabilities.lock.json": "project", ".cm/capabilities.lock.json": "projectLocal" };

/** The server entries of the lockfiles among the discovered sources. A lockfile that cannot be read has no entries. */
export function parseLocks(files: readonly { path: string; root?: number; content: string }[]): CapLock[] {
  const out: CapLock[] = [];
  for (const file of files) {
    const scope = LOCK_PATHS[file.path];
    if (!scope) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(file.content.replace(/^\uFEFF/, ""));
    } catch {
      continue;
    }
    const entries = isObject(doc) && isObject(doc["entries"]) ? Object.entries(doc["entries"]).slice(0, MAX_SERVERS) : [];
    for (const [key, entry] of entries) {
      const id = key.startsWith("mcpServer:") ? key.slice("mcpServer:".length) : "";
      if (!SERVER_ID.test(id) || !isObject(entry)) continue;
      const definitionDigest = digestIn(entry["definitionDigest"]);
      if (!definitionDigest) continue;
      const pack = isObject(entry["package"]) ? entry["package"] : {};
      const name = text(pack["name"], 214);
      const version = text(pack["version"], 64);
      out.push({ scope, ...rootOf(file.root), id, definitionDigest, ...(name && version ? { package: `${name}@${version}` } : {}) });
    }
  }
  return out;
}

export interface CapPrompt { alias: string; name: string; description: string; arguments: string[] }
export interface CapResource { alias: string; uri: string; name: string; description: string; mimeType: string; template: boolean }
export interface CapItems { prompts: CapPrompt[]; resources: CapResource[] }

const MAX_ITEMS = 1024;

/** `capabilities.items`: what trusted servers offer besides tools, under their own names. All of it is the server's text. */
export function parseItems(raw: unknown): CapItems | undefined {
  if (!isObject(raw) || !Array.isArray(raw["prompts"]) || !Array.isArray(raw["resources"])) return undefined;
  const prompts = list(raw["prompts"], MAX_ITEMS).flatMap((v): CapPrompt[] => {
    if (!isObject(v) || typeof v["alias"] !== "string" || !SERVER_ALIAS.test(v["alias"])) return [];
    const name = text(v["original"], 128);
    const args = list(v["arguments"], 32).flatMap((a) => {
      const label = isObject(a) ? text(a["name"], 64) : "";
      return label && isObject(a) ? [a["required"] === true ? label : `${label}?`] : [];
    });
    return name ? [{ alias: v["alias"], name, description: text(v["description"], 300), arguments: args }] : [];
  });
  const resource = (template: boolean) => (v: unknown): CapResource[] => {
    if (!isObject(v) || typeof v["alias"] !== "string" || !SERVER_ALIAS.test(v["alias"])) return [];
    const original = v[template ? "uriTemplate" : "original"];
    const uri = typeof original === "string" ? safeTarget(original) : "";
    return uri ? [{ alias: v["alias"], uri, name: text(v["name"], 128), description: text(v["description"], 300), mimeType: text(v["mimeType"], 80), template }] : [];
  };
  return { prompts, resources: [...list(raw["resources"], MAX_ITEMS).flatMap(resource(false)), ...list(raw["templates"], MAX_ITEMS).flatMap(resource(true))] };
}

/** The id a button uses for a definition (the Control Center never sends a path). */
export const definitionKey = (d: Pick<CapDefinition, "kind" | "name" | "root">): string => `${d.kind}:${d.name}${d.root === undefined ? "" : `:${d.root}`}`;
export const findDefinition = (s: CapSnapshot | undefined, key: string): CapDefinition | undefined => s?.definitions.find((d) => definitionKey(d) === key);
export const findServer = (s: CapSnapshot | undefined, alias: string): CapServer | undefined => s?.servers.find((x) => x.alias === alias);
