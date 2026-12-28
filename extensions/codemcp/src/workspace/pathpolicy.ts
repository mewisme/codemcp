import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MAX_POLICY_LAYERS, ProtocolError, type ExecutionEnvelope, type PolicySpec, type RootBinding, type WorkspaceRoot } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { EditorApi, FileEdit, Loc } from "./editor-api.js";
import type { FileAccess } from "./files.js";
import { canonicalSegments, folderBase, joinUri } from "./fsguard.js";

/**
 * Per-agent path confinement, enforced at the workspace host's file boundary.
 *
 * The gateway attaches the compiled layers of an agent's path policy to the call's envelope (`env.pathPolicy`). Here, and
 * only here, they are applied: `confineToolCtx` wraps `ToolCtx.files` and `ToolCtx.editor` for ONE call, so every tool that
 * reads, lists, searches or changes a file goes through the same checks, whatever the tool does with the result. A tool that
 * is not `aware` of the policy is refused before it runs (`assertPathClass`); a tool with no class is refused as well.
 *
 * What a check means: the path is judged twice, as named (lexical, workspace-relative POSIX form) and where it really lands
 * (symlinks and junctions resolved, nearest existing ancestor for a path that does not exist yet); both must be allowed and
 * the canonical location must be inside the canonical root. A denial is always the same error and never carries the policy,
 * the pattern that matched or an absolute path.
 *
 * Folders: every folder has its own matcher (the policy's lists plus its `roots` entry), and a path must pass the matcher of
 * EVERY folder that contains it, relative to that folder, so a nested or overlapping folder cannot widen access. A folder
 * contains another by its name or by where both really are, so one opened through a link into another counts as nested.
 *
 * Not confined: a tool that runs code (commands, eval, tests, debug, processes) reaches files
 * by means no matcher can follow, so it is `unconfinable`; open-editor-buffer reads are judged lexically (the callers reach
 * them only after a canonical check); hover text produced by a language server may quote other files.
 */

/** How a tool relates to a path policy. A tool with no class is treated as `unconfinable`. */
export type PathClass = "aware" | "pure" | "unconfinable";

/** The only message a denial carries; stable so callers and tests can rely on it. */
export const PATH_DENIED = "this path is outside the paths this agent may use";
const TOO_LARGE = "this directory is too large to check against the paths this agent may use";

export type PathOp = "read" | "write" | "list";

/** The compiled matcher (the NAPI `PathPolicy`). */
export interface PathMatcher {
  check(op: string, rel: string): { allow: boolean; reason?: string | undefined };
  mayDescend(op: string, relDir: string): boolean;
}

/** Constructor of the native matcher: the layers as JSON, case folding and Windows path rules. */
export type PathMatcherFactory = new (layersJson: string, caseInsensitive: boolean, windowsPaths: boolean) => PathMatcher;

/** What tools that must filter their own output (Git, change records) are given under a policy. Lexical: never touches the disk. */
export interface PathFilter {
  /** Whether `op` is allowed on the workspace-relative path `segs` of root `root`. */
  allows(op: PathOp, root: number, segs: readonly string[]): boolean;
  /** Whether something below the directory `segs` could be allowed for `op`. */
  mayDescend(op: PathOp, root: number, segs: readonly string[]): boolean;
}

const denied = (): ProtocolError => new ProtocolError("InvalidRequest", PATH_DENIED);
const relOf = (segs: readonly string[]): string => (segs.length === 0 ? "." : segs.join("/"));
const MAX_TREE_ENTRIES = 5000;
/** Candidate files asked from the editor before the policy filters them (the editor cannot take a predicate). */
const FIND_OVERFETCH = 10_000;

interface Located {
  root: WorkspaceRoot;
  segs: string[];
}

/** One folder's policy: all of these must allow (the native matcher takes a limited number of layers each). */
export type RootMatcher = readonly PathMatcher[];

/** The decoded segments of a folder URI, scheme and authority included, for containment between folders. */
function uriParts(uri: string): string[] {
  return folderBase(uri).split("/").map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
}

/**
 * The segments of where a folder really is; undefined when it has no canonical path. Synchronous, once per folder and call:
 * the filters of listings, diagnostics and Git output cannot wait.
 */
function realParts(uri: string, sep: string): string[] | undefined {
  if (!uri.startsWith("file:")) return undefined;
  try {
    const parts = realpathSync.native(fileURLToPath(uri)).split(sep);
    return parts.at(-1) === "" ? parts.slice(0, -1) : parts;
  } catch {
    return undefined;
  }
}

/** The checks of one call. Everything is derived from the compiled matcher; nothing is cached across calls. */
export class PathGuard implements PathFilter {
  private rootReal = new Map<number, Promise<string | undefined>>();
  private readonly fold: (s: string) => string;
  /** The folders' segments, as they are named and where they really are. */
  private readonly views: (string[] | undefined)[][];

  /** `matchers[i]` is the policy of `roots[i]`. */
  constructor(private readonly matchers: readonly RootMatcher[], readonly roots: readonly WorkspaceRoot[], private readonly raw: FileAccess) {
    this.fold = raw.caseInsensitive ? (s) => s.toLowerCase() : (s) => s;
    this.views = roots.length === 1 ? [] : [roots.map((r) => uriParts(r.uri)), roots.map((r) => realParts(r.uri, raw.pathSep))];
  }

  /** Whether every folder containing `segs` of the folder at `root` passes `test` with the path relative to it. */
  private everywhere(root: number, segs: readonly string[], test: (m: PathMatcher, rel: string) => boolean): boolean {
    const at = this.roots.findIndex((r) => r.index === root);
    if (at < 0) return false;
    const passes = (i: number, rel: readonly string[]): boolean => this.matchers[i]!.every((m) => test(m, relOf(rel)));
    return passes(at, segs) && this.views.every((folders) => {
      const own = folders[at];
      if (own === undefined) return true;
      // Relative paths stay as the caller spelled them, not folded: the matcher folds case itself.
      const full = [...own, ...segs];
      return folders.every((base, i) => i === at || base === undefined || base.length > full.length || base.some((p, n) => this.fold(p) !== this.fold(full[n]!)) || passes(i, full.slice(base.length)));
    });
  }

  allows(op: PathOp, root: number, segs: readonly string[]): boolean {
    return this.everywhere(root, segs, (m, rel) => m.check(op, rel).allow);
  }

  mayDescend(op: PathOp, root: number, segs: readonly string[]): boolean {
    return this.everywhere(root, segs, (m, rel) => m.mayDescend(op, rel));
  }

  /** The root a URI lies in and its segments below it; undefined for anything else (another scheme, a query, a fragment). */
  locate(uri: string): Located | undefined {
    let best: { root: WorkspaceRoot; base: string } | undefined;
    for (const root of this.roots) {
      const base = folderBase(root.uri);
      if ((uri === base || uri.startsWith(base + "/")) && (best === undefined || base.length > best.base.length)) best = { root, base };
    }
    if (best === undefined) return undefined;
    const tail = uri.slice(best.base.length + 1);
    if (/[?#]/.test(tail)) return undefined;
    try {
      return { root: best.root, segs: tail.split("/").filter((s) => s !== "").map((s) => decodeURIComponent(s)) };
    } catch {
      return undefined;
    }
  }

  /** Lexical allow for a URI (sync): the filter for results that name a file. */
  allowsUri(op: PathOp, uri: string): boolean {
    const l = this.locate(uri);
    return l !== undefined && this.allows(op, l.root.index, l.segs);
  }

  /** The canonical segments of a located path, `null` when the root has no canonical form (virtual file system). Throws when it leaves the root. */
  private async canonical(l: Located, uri: string): Promise<string[] | null> {
    let rootReal = this.rootReal.get(l.root.index);
    if (rootReal === undefined) {
      rootReal = this.raw.realpath(l.root.uri).catch(() => undefined);
      this.rootReal.set(l.root.index, rootReal);
    }
    const rr = await rootReal;
    if (rr === undefined) return null;
    for (let n = l.segs.length; n >= 0; n--) {
      const probe = n === l.segs.length ? uri : joinUri(l.root.uri, l.segs.slice(0, n));
      let real: string | undefined;
      try {
        real = await this.raw.realpath(probe);
      } catch (e) {
        if (typeof e === "object" && e !== null && "code" in e && (e.code === "ENOENT" || e.code === "ENOTDIR")) continue;
        throw denied();
      }
      if (real === undefined) return null;
      const inside = canonicalSegments(rr, real, this.raw.caseInsensitive, this.raw.pathSep);
      if (inside === undefined) throw denied();
      return [...inside, ...l.segs.slice(n)];
    }
    return null;
  }

  private permits(op: PathOp | "any", root: number, segs: readonly string[]): boolean {
    if (op === "any") return this.allows("read", root, segs) || this.allows("write", root, segs) || this.mayDescend("read", root, segs) || this.mayDescend("write", root, segs);
    return this.allows(op, root, segs);
  }

  /** Throws unless `op` is allowed on the URI as named AND where it really lands. `any` means readable or writable (existence probes). */
  async require(op: PathOp | "any", uri: string): Promise<void> {
    const l = this.locate(uri);
    if (l === undefined || !this.permits(op, l.root.index, l.segs)) throw denied();
    const canon = await this.canonical(l, uri);
    if (canon !== null && !this.permits(op, l.root.index, canon)) throw denied();
  }

  /** The same check for a directory that is about to disappear or move: it and everything below it must be writable. */
  async requireWriteTree(uri: string): Promise<string[][]> {
    const l = this.locate(uri);
    if (l === undefined) throw denied();
    const isDir = await this.raw.stat(uri).then((s) => s.kind === "directory", () => false);
    if (!isDir) {
      await this.require("write", uri);
      return [];
    }
    if (!this.mayDescend("write", l.root.index, l.segs)) throw denied();
    await this.canonical(l, uri);
    const below: string[][] = [];
    const walk = async (dirUri: string, rel: string[]): Promise<void> => {
      for (const e of await this.raw.list(dirUri)) {
        const next = [...rel, e.name];
        const childUri = joinUri(dirUri, [e.name]);
        if (e.kind === "directory") {
          if (!this.mayDescend("write", l.root.index, [...l.segs, ...next])) throw denied();
          await walk(childUri, next);
        } else {
          if (below.length >= MAX_TREE_ENTRIES) throw new ProtocolError("InvalidRequest", TOO_LARGE);
          await this.require("write", childUri);
          below.push(next);
        }
      }
    };
    await walk(uri, []);
    return below;
  }
}

/** `ToolCtx.files` under a policy. Every URI-taking call is judged here; nothing outside the read policy is opened, stat'ed or listed. */
export function guardFiles(inner: FileAccess, g: PathGuard): FileAccess {
  return {
    caseInsensitive: inner.caseInsensitive,
    pathSep: inner.pathSep,
    realpath: (uri) => inner.realpath(uri),
    confine: (uri, op) => g.require(op, uri),
    openDocument(uri) {
      if (!g.allowsUri("read", uri)) throw denied();
      return inner.openDocument(uri);
    },
    async readDisk(uri) {
      await g.require("read", uri);
      return inner.readDisk(uri);
    },
    async stat(uri) {
      await g.require("any", uri);
      return inner.stat(uri);
    },
    async list(uri) {
      await g.require("list", uri);
      const l = g.locate(uri);
      const entries = await inner.list(uri);
      if (l === undefined) throw denied();
      return entries.filter((e) => {
        const segs = [...l.segs, e.name];
        return e.kind === "directory" ? g.mayDescend("read", l.root.index, segs) : g.allows("read", l.root.index, segs);
      });
    },
  };
}

/**
 * `ToolCtx.editor` under a policy. Reads are checked on the file asked about and on every location returned; every change is
 * checked for ALL of its targets before the first one is made, so a multi-file edit with one target outside is refused whole.
 */
export function guardEditor(inner: EditorApi, g: PathGuard): EditorApi {
  const keep = (locs: Loc[]): Loc[] => locs.filter((l) => g.allowsUri("read", l.uri));
  return {
    ...inner,
    activeContext() {
      const a = inner.activeContext();
      const showable = a.activeFile !== undefined && g.allowsUri("read", a.activeFile);
      return { openDocuments: a.openDocuments.filter((d) => g.allowsUri("read", d.uri)), ...(showable ? { activeFile: a.activeFile, ...(a.activeDirty !== undefined ? { activeDirty: a.activeDirty } : {}), ...(a.selection !== undefined ? { selection: a.selection } : {}) } : {}) };
    },
    async findFiles(root, glob, max) {
      const index = g.roots.find((r) => r.uri === root.uri)?.index ?? 0;
      // Fewer than `max` paths must mean that there are no more, so a list cut before it was filtered is asked for again, longer.
      for (let limit = Math.max(max, FIND_OVERFETCH); ; limit *= 4) {
        const found = await inner.findFiles(root, glob, limit);
        const allowed = found.filter((rel) => g.allows("read", index, rel.split("/")));
        if (allowed.length >= max || found.length < limit) return allowed.slice(0, max);
      }
    },
    diagnostics: () =>
      inner.diagnostics().filter((d) => g.allowsUri("read", d.uri)).map((d) => (d.related ? { ...d, related: d.related.filter((r) => g.allowsUri("read", r.uri)) } : d)),
    async workspaceSymbols(query) {
      return (await inner.workspaceSymbols(query)).filter((s) => g.allowsUri("read", s.uri));
    },
    async definitions(uri, line, column) {
      await g.require("read", uri);
      return keep(await inner.definitions(uri, line, column));
    },
    async references(uri, line, column, includeDeclaration) {
      await g.require("read", uri);
      return keep(await inner.references(uri, line, column, includeDeclaration));
    },
    async implementations(uri, line, column) {
      await g.require("read", uri);
      return keep(await inner.implementations(uri, line, column));
    },
    async documentSymbols(uri) {
      await g.require("read", uri);
      return inner.documentSymbols(uri);
    },
    async hover(uri, line, column) {
      await g.require("read", uri);
      return inner.hover(uri, line, column);
    },
    async codeActions(uri, a, b, c, d) {
      await g.require("read", uri);
      return inner.codeActions(uri, a, b, c, d);
    },
    async renameEdits(uri, line, column, newName) {
      await g.require("read", uri);
      const r = await inner.renameEdits(uri, line, column, newName);
      for (const f of r.files) await g.require("write", f.uri);
      return r;
    },
    async applyWorkspaceEdit(files: FileEdit[], opts) {
      for (const f of files) await g.require("write", f.uri);
      return inner.applyWorkspaceEdit(files, opts);
    },
    async applyTextEdits(uri, edits, opts) {
      await g.require("write", uri);
      return inner.applyTextEdits(uri, edits, opts);
    },
    async writeFile(uri, content, opts) {
      await g.require("write", uri);
      return inner.writeFile(uri, content, opts);
    },
    async deletePath(uri, recursive) {
      await g.requireWriteTree(uri);
      return inner.deletePath(uri, recursive);
    },
    async renamePath(from, to) {
      const below = await g.requireWriteTree(from);
      const target = g.locate(to);
      if (target === undefined) throw denied();
      if (below.length === 0) await g.require("write", to);
      else {
        if (!g.allows("write", target.root.index, target.segs) && !g.mayDescend("write", target.root.index, target.segs)) throw denied();
        for (const rel of below) await g.require("write", joinUri(to, rel));
      }
      return inner.renamePath(from, to);
    },
  };
}

/** Refuses a tool that the policy cannot confine. Without a policy nothing changes. */
export function assertPathClass(tool: string, cls: PathClass | undefined, env: ExecutionEnvelope): void {
  if (env.pathPolicy === undefined) return;
  if (cls === "aware" || cls === "pure") return;
  throw new ProtocolError("UnsupportedCapability", `${tool} cannot be confined to a path policy`);
}

/** The plain layers of one folder: each layer's lists, then its entry for the folder (nothing when it lists none). */
function folderLayers(layers: readonly PolicySpec[], id: string | undefined, name: string, uniqueName: boolean): PolicySpec[] {
  return layers.flatMap(({ roots, ...lists }) => {
    if (roots === undefined) return [lists];
    const keys = new Set([...(id === undefined ? [] : [id]), ...(uniqueName ? [name] : [])]);
    const entries = [...keys].flatMap((k) => (Object.hasOwn(roots, k) ? [roots[k]!] : []));
    return [lists, ...(entries.length > 0 ? entries : [{ read: [], write: [] }])];
  });
}

/** One matcher per folder; throws what the native constructor throws. */
function folderMatchers(layers: readonly PolicySpec[], roots: readonly WorkspaceRoot[], binding: RootBinding | undefined, compile: (layers: readonly PolicySpec[]) => PathMatcher): RootMatcher[] {
  // Without per-folder entries every folder has the same policy.
  if (layers.every((l) => l.roots === undefined)) {
    const shared = [compile(layers)];
    return roots.map(() => shared);
  }
  const names = roots.map((r, i) => binding?.names[i] ?? r.name);
  return roots.map((_, i) => {
    const flat = folderLayers(layers, binding?.ids[i], names[i]!, names.indexOf(names[i]!) === names.lastIndexOf(names[i]!));
    const chunks: PathMatcher[] = [];
    for (let n = 0; n < flat.length; n += MAX_POLICY_LAYERS) chunks.push(compile(flat.slice(n, n + MAX_POLICY_LAYERS)));
    return chunks;
  });
}

/**
 * The context one call runs with: unchanged without a policy; with one, files and editor are wrapped and `paths` is set. A
 * policy that cannot be compiled, or a host without the native matcher, refuses the call (fail closed).
 */
export function confineToolCtx(ctx: ToolCtx, env: ExecutionEnvelope, factory: PathMatcherFactory | undefined, platform: string): ToolCtx {
  if (env.pathPolicy === undefined) return ctx;
  if (factory === undefined) throw new ProtocolError("UnsupportedCapability", "a path policy needs the native module, which is unavailable");
  let matchers: RootMatcher[];
  try {
    matchers = folderMatchers(env.pathPolicy.layers, ctx.roots, env.roots, (layers) => new factory(JSON.stringify(layers), platform === "win32" || platform === "darwin", platform === "win32"));
  } catch {
    throw new ProtocolError("InvalidRequest", "the path policy cannot be compiled");
  }
  const guard = new PathGuard(matchers, ctx.roots, ctx.files);
  return { ...ctx, files: guardFiles(ctx.files, guard), editor: guardEditor(ctx.editor, guard), paths: guard };
}
