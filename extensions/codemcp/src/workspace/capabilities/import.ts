// A read-only preview of what `.vscode/mcp.json` and `.mcp.json` would look like as CodeMCP definitions. The sources are
// never changed, nothing is activated, and no secret value leaves the file.
import { promises as fsp } from "node:fs";
import { readContained } from "./read.js";
import { isSecretEnv, secretArgs, urlHasSecret } from "./secrets.js";

export type ImportSource = ".vscode/mcp.json" | ".mcp.json";

export interface ImportEntry {
  source: ImportSource;
  /** Name in the source file. */
  name: string;
  /** Suggested CodeMCP server id. */
  id: string;
  /** Absent when the entry cannot be expressed. Imported definitions start disabled. */
  server?: Record<string, unknown>;
  /** Fields holding secrets; their values are not copied. */
  secrets: string[];
  /** Fields or values CodeMCP has no equivalent for. */
  unsupported: string[];
}

export interface ImportPreview {
  entries: ImportEntry[];
  problems: { path: ImportSource; message: string }[];
}

const SOURCES: readonly { source: ImportSource; key: "servers" | "mcpServers" }[] = [
  { source: ".vscode/mcp.json", key: "servers" },
  { source: ".mcp.json", key: "mcpServers" },
];
const MAX_ENTRIES = 256;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (s: string): string => s.slice(0, 128);

/** VS Code's `mcp.json` is JSON with comments and trailing commas; strings are left alone. */
function fromJsonc(text: string): unknown {
  // An unterminated string or comment is consumed to the end, so a hostile file is scanned once (JSON.parse rejects it).
  const plain = text.replace(/("(?:[^"\\]|\\.)*(?:"|\\?$))|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (_, s: string | undefined) => s ?? " ");
  return JSON.parse(plain.replace(/("(?:[^"\\]|\\.)*(?:"|\\?$))|,(?=\s*[}\]])/g, (_, s: string | undefined) => s ?? ""));
}

/** `${workspaceFolder}` and a path below it become relative paths; any other variable cannot be expressed. */
function relativeCwd(cwd: string): string | undefined {
  const m = /^\$\{workspaceFolder\}(?:[/\\](.*))?$/.exec(cwd);
  const path = m ? m[1] || "." : cwd;
  return path.includes("${") || /^(?:[/\\~]|[A-Za-z]:)/.test(path) || path.split(/[/\\]/).includes("..") ? undefined : path;
}

function mapEntry(source: ImportSource, name: string, id: string, raw: unknown): ImportEntry {
  const entry: ImportEntry = { source, name: short(name), id, secrets: [], unsupported: [] };
  if (!isObject(raw)) {
    entry.unsupported.push("entry");
    return entry;
  }
  const { type, command, args, env, cwd, url, headers, ...rest } = raw;
  entry.unsupported.push(...Object.keys(rest).map(short));
  if (isObject(headers)) for (const h of Object.keys(headers)) entry.secrets.push(short(`headers.${h}`));
  else if (headers !== undefined) entry.unsupported.push("headers");

  const kind = type ?? (typeof url === "string" ? "http" : "stdio");
  if (kind === "stdio") {
    if (typeof command !== "string" || command === "" || command.includes("${")) {
      entry.unsupported.push("command");
      return entry;
    }
    const list = args ?? [];
    if (!Array.isArray(list) || !list.every((a) => typeof a === "string") || list.some((a) => a.includes("${"))) {
      entry.unsupported.push("args");
      return entry;
    }
    const secret = secretArgs(list);
    if (secret.length > 0 || isSecretEnv("", command)) {
      // Dropping one argument would change what runs, so nothing of the entry is copied.
      entry.secrets.push(...(secret.length > 0 ? secret.map((i) => `args[${i}]`) : ["command"]));
      return entry;
    }
    const vars: [string, string][] = [];
    if (env !== undefined && !isObject(env)) entry.unsupported.push("env");
    for (const [key, value] of Object.entries(isObject(env) ? env : {})) {
      if (typeof value !== "string" || isSecretEnv(key, value) || value.includes("${")) entry.secrets.push(short(`env.${key}`));
      else vars.push([key, value]);
    }
    let dir: string | undefined;
    if (cwd !== undefined) {
      dir = typeof cwd === "string" ? relativeCwd(cwd) : undefined;
      if (dir === undefined) entry.unsupported.push("cwd");
    }
    entry.server = { transport: "stdio", command, args: list, ...(vars.length > 0 ? { env: Object.fromEntries(vars) } : {}), ...(dir === undefined ? {} : { cwd: dir }), enabled: false };
    return entry;
  }
  if (kind !== "http" && kind !== "streamable-http" && kind !== "streamableHttp") {
    entry.unsupported.push("type");
    return entry;
  }
  if (typeof url !== "string" || url.includes("${") || !/^https?:\/\//i.test(url)) entry.unsupported.push("url");
  else if (urlHasSecret(url)) entry.secrets.push("url");
  else entry.server = { transport: "streamableHttp", url, enabled: false };
  for (const [field, value] of Object.entries({ command, args, env, cwd })) if (value !== undefined) entry.unsupported.push(field);
  return entry;
}

export async function previewImport(root: string): Promise<ImportPreview> {
  const out: ImportPreview = { entries: [], problems: [] };
  const rootReal = await fsp.realpath(root);
  const ids = new Set<string>();
  for (const { source, key } of SOURCES) {
    const read = await readContained(rootReal, source.split("/"));
    if (read.kind === "missing") continue;
    if (read.kind === "problem") {
      out.problems.push({ path: source, message: `${source} ${read.message}` });
      continue;
    }
    let servers: unknown;
    try {
      const doc = fromJsonc(read.text);
      servers = isObject(doc) ? (doc[key] ?? {}) : undefined;
    } catch {
      servers = undefined; // the parser's message would quote the file, which may hold secrets
    }
    if (!isObject(servers)) {
      out.problems.push({ path: source, message: `${source} is not a readable server list` });
      continue;
    }
    for (const [name, raw] of Object.entries(servers)) {
      if (out.entries.length >= MAX_ENTRIES) {
        out.problems.push({ path: source, message: `only the first ${MAX_ENTRIES} servers are shown` });
        return out;
      }
      const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28).replace(/-+$/, "") || "server";
      let id = stem;
      for (let n = 2; ids.has(id); n++) id = `${stem}-${n}`;
      ids.add(id);
      out.entries.push(mapEntry(source, name, id, raw));
    }
  }
  return out;
}
