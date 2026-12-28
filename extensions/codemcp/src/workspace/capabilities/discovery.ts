// Passive discovery of the capability definition files of all roots and of the global directory. Only what is on disk
// counts (unsaved editor buffers do not), only known names are read, and nothing is parsed, executed or fetched.
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILES, DEFINITION_DIRS, MAX_DEFINITIONS_PER_DIR, PROJECT_LAYOUT, type ConfigScope, type GlobalDir } from "./layout.js";
import { caseInsensitiveFs, containedPath, readContained } from "./read.js";

export interface DiscoveryRoot {
  index: number;
  name: string;
  /** Local directory, or null for a root that is not on the workspace host's file system. */
  path: string | null;
}

export interface SourceFile {
  scope: ConfigScope;
  root?: number;
  /** Relative to the scope base with `/`: `.agents/mcp.json` in a root, `mcp.json` globally. */
  path: string;
  content: string;
  digest: string;
}

export interface SourceProblem {
  path: string;
  code: string;
  message: string;
  /** What exists and was not read, as `SourceFile` names it: a file, a definition directory, or a whole configuration directory. It still overrides lower scopes. */
  source?: UnreadSource;
}

export type UnreadSource = Pick<SourceFile, "scope" | "root" | "path">;

export interface Sources {
  files: SourceFile[];
  problems: SourceProblem[];
}

/** Entries looked at in one definition directory before the rest is ignored. */
const MAX_DIR_ENTRIES = 1024;

async function listDefinitions(dir: string): Promise<{ names: string[]; complete: boolean }> {
  const names: string[] = [];
  let seen = 0;
  let complete = true;
  for await (const e of await fsp.opendir(dir)) {
    if (++seen > MAX_DIR_ENTRIES) {
      complete = false;
      break;
    }
    if ((e.isFile() || e.isSymbolicLink()) && /\.(md|json)$/i.test(e.name)) names.push(e.name);
  }
  return { names: names.sort(), complete };
}

async function realpathOrUndefined(p: string): Promise<string | undefined> {
  try {
    return await fsp.realpath(p);
  } catch {
    return undefined;
  }
}

/** Reads one configuration directory: `prefix` is its path below `baseReal` (`[]` for the global directory). */
async function readDir(baseReal: string, prefix: readonly string[], scope: ConfigScope, root: number | undefined, label: string, out: Sources): Promise<void> {
  const report = (rel: string, code: string, message: string): void => {
    const path = label + [...prefix, rel].join("/");
    const source: UnreadSource = { scope, ...(root === undefined ? {} : { root }), path: [...prefix, rel].join("/") };
    out.problems.push({ path, code, message: `${root === undefined ? "" : `root ${root}: `}${path} ${message}`, source });
  };
  const read = async (rel: string[]): Promise<void> => {
    const r = await readContained(baseReal, [...prefix, ...rel]);
    if (r.kind === "missing") return;
    if (r.kind === "problem") report(rel.join("/"), r.code, r.message);
    else out.files.push({ scope, ...(root === undefined ? {} : { root }), path: [...prefix, ...rel].join("/"), content: r.text, digest: r.digest });
  };
  for (const name of CONFIG_FILES) await read([name]);
  for (const def of DEFINITION_DIRS) {
    // The directory itself must be contained before it is listed: a link must not even enumerate what is outside.
    const found = await containedPath(baseReal, join(baseReal, ...prefix, def));
    if (!("real" in found)) {
      if (found.kind === "problem") report(def, found.code, found.message);
      continue;
    }
    let names: string[];
    let complete: boolean;
    try {
      ({ names, complete } = await listDefinitions(found.real));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOTDIR") report(def, "unreadable", "cannot be listed");
      continue;
    }
    if (names.length > MAX_DEFINITIONS_PER_DIR) report(def, "tooManyFiles", `holds more than ${MAX_DEFINITIONS_PER_DIR} definitions; the rest are ignored`);
    else if (!complete) report(def, "tooManyFiles", `holds more than ${MAX_DIR_ENTRIES} files; the rest are ignored`);
    for (const name of names.slice(0, MAX_DEFINITIONS_PER_DIR)) await read([def, name]);
  }
}

/** Global first, then every root in order (`.agents`, then `.cm`). */
export async function discoverSources(roots: readonly DiscoveryRoot[], global: GlobalDir): Promise<Sources> {
  const out: Sources = { files: [], problems: [] };
  if (global.problem !== undefined) out.problems.push({ path: global.label, code: "invalidConfigDir", message: global.problem });
  const globalReal = global.dir === undefined ? undefined : await realpathOrUndefined(global.dir);
  if (globalReal !== undefined) await readDir(globalReal, [], "global", undefined, `${global.label}/`, out);
  const same = (a: string, b: string): boolean => (caseInsensitiveFs ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (const r of roots) {
    if (r.path === null) continue;
    const rootReal = await realpathOrUndefined(r.path);
    if (rootReal === undefined) continue;
    for (const { scope, dir } of PROJECT_LAYOUT) {
      // A home folder opened as a workspace: its `.cm` is the global directory and is not read a second time.
      const real = await realpathOrUndefined(join(rootReal, dir));
      if (real === undefined || (globalReal !== undefined && same(real, globalReal))) continue;
      await readDir(rootReal, [dir], scope, r.index, "", out);
    }
  }
  return out;
}
