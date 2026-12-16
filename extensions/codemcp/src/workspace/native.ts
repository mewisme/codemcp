import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { PathMatcherFactory } from "./pathpolicy.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeDiagnostic, type BuildIdentity, type NativeState } from "@codemcp/protocol";

/** Surface of the NAPI module (`crates/native-workspace`). */
export interface NativeApi {
  nativeInfo(): { version: string; protocolVersion: number; target: string };
  validateEnvelope(raw: string): string;
  echoAsync(value: string): Promise<string>;
  astLanguageForPath(path: string): string | null;
  astSearch(language: string, source: string, pattern: string, maxResults: number, maxSnippetChars: number): string;
  astOutline(language: string, source: string, maxResults: number): string;
  vcsParseDiff(text: string): string;
  isolationCreate(root: string, scratch: string, id: string): string;
  isolationReset(path: string, scratch: string, baselineTree: string): void;
  isolationApply(path: string, scratch: string, patch: string): string;
  isolationRemove(root: string, path: string, scratch: string): void;
  vcsSelectPatch(diffText: string, path: string, idsJson: string): string;
  vcsValidateMessage(message: string, changedJson: string): string;
  vcsOrderGroups(depsJson: string): string;
  vcsForbiddenPath(path: string): string | null;
  astResolveLanguage(alias: string): string | null;
  astSetGrammarDir(dir: string): void;
  astGrammarStatus(): string;
  astGrammarInstall(language: string, compressed: Uint8Array): string;
  astRewrite(language: string, source: string, pattern: string, replacement: string, maxResults: number): string;
  editAnchoredView(text: string, first: number, last: number): string;
  editRevision(text: string): string;
  editDiff(path: string, oldText: string, newText: string): string;
  editApplyAnchored(text: string, editsJson: string): string;
  /** Condenses a finished command's output with the engine minimizer (absent in an older native module: no condensing). */
  minimizeOutput?(command: string, text: string, exitCode: number): { text: string; changed: boolean; filter: string };
  /** Bounded parse cache (absent in an older native module, which then parses every request afresh). */
  AstCache?: new (maxEntries: number, maxBytes: number) => AstCacheHandle;
  RegexSearch: new (pattern: string, caseInsensitive: boolean) => { scan(text: string, max: number): string };
  AgentEngine: new (path: string, identity: string) => AgentEngineHandle;
  /** Matcher of an agent's path policy (absent in an older native module: a call that carries a policy is refused). */
  PathPolicy?: PathMatcherFactory;
  MemoryStore: new (path: string, identity: string) => { call(method: string, argsJson: string, principal: string): string; close(): void };
  /** Work-plan database (absent in an older native module: plans are then unavailable). */
  PlanStore?: new (path: string, identity: string) => { call(method: string, argsJson: string, principal: string): string; close(): void };
}

/** The NAPI AstCache: the same queries as the module functions, over a bounded parse cache. */
export interface AstCacheHandle {
  search(language: string, source: string, pattern: string, maxResults: number, maxSnippetChars: number, path?: string): string;
  outline(language: string, source: string, maxResults: number, path?: string): string;
  rewrite(language: string, source: string, pattern: string, replacement: string, maxResults: number, path?: string): string;
  stats(): string;
  reset(): void;
}

/** One workspace's conversation-task engine (the NAPI AgentEngine). */
export interface AgentEngineHandle {
  call(method: string, argsJson: string, principal: string): string;
  bind(generation: number): void;
  fenceAll(): void;
  readiness(): string;
  close(): void;
}

export interface NativeLoadResult {
  state: NativeState;
  api?: NativeApi;
}

export interface NativeLoaderDeps {
  /** Loads a `.node` file; defaults to Node's `require`. Injected so failures can be tested with real files. */
  load(file: string): unknown;
  platform: string;
  arch: string;
}

/**
 * Loads the platform binary. Never throws: any failure becomes `state: "unavailable"` with a sanitized reason,
 * so a missing or corrupt binary degrades the extension instead of crashing the extension host.
 *
 * The binary is copied to `storageDir` first (content-addressed) so the installed extension files are never
 * locked by the loaded library (Windows) and updates/uninstalls keep working.
 */
export function loadNative(extensionPath: string, storageDir: string, identity: BuildIdentity, deps: NativeLoaderDeps): NativeLoadResult {
  const unavailable = (reason: string): NativeLoadResult => ({ state: { state: "unavailable", reason: sanitizeDiagnostic(reason) } });
  const source = join(extensionPath, "native", `${deps.platform}-${deps.arch}.node`);
  if (!existsSync(source)) return unavailable(`no native module for ${deps.platform}-${deps.arch}`);
  let target: string;
  try {
    mkdirSync(storageDir, { recursive: true });
    const bytes = readFileSync(source);
    const digest = createHash("sha256").update(bytes).digest("hex");
    // A truncated or damaged library can crash the process when it is mapped (SIGBUS), so nothing is loaded that does not
    // match the record written when it was built. Packaged builds always carry the record.
    const recordFile = `${source}.sha256`;
    if (existsSync(recordFile) && readFileSync(recordFile, "utf8").trim() !== digest) return unavailable("native module does not match its integrity record");
    const hash = digest.slice(0, 16);
    target = join(storageDir, `codemcp-native-${hash}.node`);
    // Staged through a unique temporary name and renamed, so another window never maps a half-written copy.
    if (!existsSync(target)) {
      const part = `${target}.${process.pid}.${Date.now().toString(36)}.part`;
      writeFileSync(part, bytes);
      try { renameSync(part, target); } catch (e) { try { unlinkSync(part); } catch { /* gone */ } if (!existsSync(target)) throw e; }
    }
    pruneOldCopies(storageDir, target);
  } catch (e) {
    return unavailable(`cannot stage native module: ${e instanceof Error ? e.message : "error"}`);
  }
  let api: NativeApi;
  try {
    api = deps.load(target) as NativeApi;
    if (typeof api.nativeInfo !== "function" || typeof api.validateEnvelope !== "function") {
      return unavailable("native module has an unexpected interface");
    }
  } catch (e) {
    return unavailable(`native module failed to load: ${e instanceof Error ? e.message : "error"}`);
  }
  let info: ReturnType<NativeApi["nativeInfo"]>;
  try {
    info = api.nativeInfo();
  } catch {
    return unavailable("native module failed its self-check");
  }
  if (info.protocolVersion !== identity.protocolVersion || info.version !== identity.componentVersion) {
    return unavailable(`native module build mismatch (module ${info.version}/p${info.protocolVersion}, extension ${identity.componentVersion}/p${identity.protocolVersion})`);
  }
  return { state: { state: "loaded", version: info.version }, api };
}

function pruneOldCopies(dir: string, keep: string): void {
  try {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (p !== keep && f.startsWith("codemcp-native-") && f.endsWith(".node") && statSync(p).isFile()) {
        try { unlinkSync(p); } catch { /* still loaded by another window: leave it */ }
      }
    }
  } catch { /* best effort */ }
}
