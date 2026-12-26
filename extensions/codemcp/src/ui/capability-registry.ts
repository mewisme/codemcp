// Search of the Official MCP Registry, only when the person asks. Metadata only: nothing is downloaded or run. One bounded
// HTTPS request per page; the answer is untrusted text. Importing a result makes a disabled definition that still needs the
// owner's trust. API: GET /v0.1/servers?search=&version=latest&limit=&cursor= (registry OpenAPI).
import { ProtocolError } from "@codemcp/protocol";
import { plaintextSecrets, urlHasSecret } from "../workspace/capabilities/secrets.js";
import { isObject } from "./capabilities-model.js";
import { plain } from "./presentation/copy.js";

export const REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0.1/servers";
export const PAGE_LIMIT = 20;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10_000;

export interface RegistryEntry {
  name: string;
  title: string;
  description: string;
  version: string;
  /** Suggested CodeMCP server id. */
  id: string;
  /** Absent when CodeMCP cannot express the server (legacy transport, other package types). */
  server?: Record<string, unknown>;
  /** What the person still has to provide or what was left out. */
  notes: string[];
}
export interface RegistryPage { entries: RegistryEntry[]; nextCursor?: string }

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

const array = (v: unknown, max = 32): Record<string, unknown>[] => (Array.isArray(v) ? v.slice(0, max).filter(isObject) : []);
const str = (v: unknown, max: number): string => (typeof v === "string" ? plain(v.slice(0, max * 4), max) : "");

export const registryId = (name: string): string =>
  name.slice(name.lastIndexOf("/") + 1).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 32).replace(/-+$/, "") || "server";

/** Literal values only: a value with a `{variable}` or a missing one cannot be written for the person. */
function literalArgs(raw: unknown, notes: string[]): string[] {
  const out: string[] = [];
  for (const a of array(raw)) {
    const value = typeof a["value"] === "string" ? a["value"] : typeof a["default"] === "string" ? a["default"] : undefined;
    const flag = a["type"] === "named" && typeof a["name"] === "string" ? a["name"] : undefined;
    if (value === undefined || value.includes("{") || value.length > 500) {
      if (a["isRequired"] === true) notes.push(`argument: ${str(a["name"] ?? a["valueHint"], 60) || "positional"}`);
      continue;
    }
    if (flag !== undefined) out.push(flag.slice(0, 100));
    out.push(value);
  }
  return out;
}

function fromPackage(p: Record<string, unknown>, id: string, notes: string[]): Record<string, unknown> | undefined {
  const { registryType, identifier, version } = p;
  const transport = isObject(p["transport"]) ? p["transport"]["type"] : undefined;
  if (transport !== "stdio" || typeof identifier !== "string" || !PACKAGE_NAME.test(identifier) || typeof version !== "string" || !VERSION.test(version)) return undefined;
  // Only the two launchers whose meaning is known; the registry's own runtime arguments are not passed to them.
  const launcher = registryType === "npm" ? { command: "npx", args: ["-y", `${identifier}@${version}`] } : registryType === "pypi" ? { command: "uvx", args: [`${identifier}==${version}`] } : undefined;
  if (!launcher) return undefined;
  const env: Record<string, string> = {};
  let auth: Record<string, unknown> | undefined;
  for (const v of array(p["environmentVariables"])) {
    const name = v["name"];
    if (typeof name !== "string" || !VARIABLE.test(name)) continue;
    if (v["isSecret"] === true) {
      if (!auth) auth = { type: "env", variable: name, credentialRef: id };
      else notes.push(`secret: ${name}`);
      continue;
    }
    const value = typeof v["value"] === "string" ? v["value"] : typeof v["default"] === "string" ? v["default"] : undefined;
    if (value !== undefined && !value.includes("{") && value.length <= 500 && plaintextSecrets({ env: { [name]: value } }).length === 0) env[name] = value;
    else if (v["isRequired"] === true) notes.push(`environment: ${name}`);
  }
  return { transport: "stdio", command: launcher.command, args: [...launcher.args, ...literalArgs(p["packageArguments"], notes)], ...(Object.keys(env).length > 0 ? { env } : {}), ...(auth ? { auth } : {}), enabled: false };
}

function fromRemote(r: Record<string, unknown>, id: string, notes: string[]): Record<string, unknown> | undefined {
  const url = r["url"];
  if (r["type"] !== "streamable-http" || typeof url !== "string" || url.length > 1000 || url.includes("{") || !/^https:\/\//i.test(url) || urlHasSecret(url)) return undefined;
  let auth: Record<string, unknown> | undefined;
  for (const h of array(r["headers"])) {
    const name = h["name"];
    if (typeof name !== "string" || !HEADER.test(name)) continue;
    if (!auth && (h["isSecret"] === true || name.toLowerCase() === "authorization")) {
      auth = name.toLowerCase() === "authorization" ? { type: "bearer", credentialRef: id } : { type: "header", name, credentialRef: id };
    } else if (h["isRequired"] === true) notes.push(`header: ${name}`);
  }
  return { transport: "streamableHttp", url, ...(auth ? { auth } : {}), enabled: false };
}

export function parseRegistryPage(raw: unknown): RegistryPage | undefined {
  if (!isObject(raw) || !Array.isArray(raw["servers"])) return undefined;
  const entries: RegistryEntry[] = [];
  for (const item of array(raw["servers"], PAGE_LIMIT)) {
    const s = item["server"];
    if (!isObject(s) || typeof s["name"] !== "string" || s["name"] === "") continue;
    const name = str(s["name"], 200);
    const id = registryId(name);
    const notes: string[] = [];
    let server: Record<string, unknown> | undefined;
    for (const r of array(s["remotes"], 8)) if ((server ??= fromRemote(r, id, notes))) break;
    if (!server) for (const p of array(s["packages"], 8)) if ((server ??= fromPackage(p, id, notes))) break;
    entries.push({ name, id, title: str(s["title"], 100) || name, description: str(s["description"], 200), version: str(s["version"], 64), ...(server ? { server } : {}), notes: server ? notes : [] });
  }
  const meta = isObject(raw["metadata"]) ? raw["metadata"] : {};
  const cursor = meta["nextCursor"];
  return { entries, ...(typeof cursor === "string" && cursor !== "" && cursor.length <= 512 ? { nextCursor: cursor } : {}) };
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new ProtocolError("InvalidRequest", "the registry answer is too large");
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

export async function searchRegistry(search: string, cursor?: string, fetcher: typeof fetch = fetch): Promise<RegistryPage> {
  const url = new URL(REGISTRY_URL);
  url.searchParams.set("search", search.slice(0, 100));
  url.searchParams.set("version", "latest");
  url.searchParams.set("limit", String(PAGE_LIMIT));
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  const response = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new ProtocolError("Internal", `the registry answered ${response.status}`);
  const text = await boundedText(response);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const page = parseRegistryPage(body);
  if (!page) throw new ProtocolError("Internal", "the registry answer could not be read");
  return page;
}
