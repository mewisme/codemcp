import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import * as vscode from "vscode";
import { setDiagnosticFolders } from "@codemcp/protocol";
import { IDENTITY } from "./build.js";
import type { MemoryHandle } from "./catalog.js";
import type { PlanHandle } from "./plans.js";
import { WorkspaceHost } from "./host.js";
import { openDocumentFinder, vscodeEditor } from "./editor.js";
import { nodeGrammarFetch } from "./grammars.js";
import { nodeFileAccess } from "./files-node.js";
import type { FileAccess } from "./files.js";
import { loadNative } from "./native.js";
import { createAssetManager, provisionPython, setActiveAssetManager, startBackgroundProvisioning } from "./assets/index.js";
import { InterpreterResolver } from "./eval/python/index.js";
import { createEvalHost } from "./eval/index.js";
import { applyRuntimeSettings, readRuntimeSettings, type RuntimeSettingsReading } from "./runtime-settings.js";

/**
 * File access through VS Code APIs: open documents (including unsaved edits) first, `workspace.fs` for bytes so
 * remote and virtual file systems work, and canonical paths for `file:` URIs to defeat symlink escapes.
 */
export function vscodeFileAccess(): FileAccess {
  const node = nodeFileAccess();
  const findOpen = openDocumentFinder(node.caseInsensitive);
  return {
    openDocument: (uri) => {
      const doc = findOpen(uri);
      if (!doc) return undefined;
      const { encoding } = doc as { encoding?: unknown }; // public API since VS Code 1.100
      return { text: doc.getText(), dirty: doc.isDirty, version: doc.version, ...(typeof encoding === "string" ? { encoding } : {}) };
    },
    readDisk: async (uri) => vscode.workspace.fs.readFile(vscode.Uri.parse(uri)),
    stat: async (uri) => {
      const s = await vscode.workspace.fs.stat(vscode.Uri.parse(uri));
      const kind = s.type & vscode.FileType.File ? "file" : s.type & vscode.FileType.Directory ? "directory" : "other";
      return { size: s.size, mtimeMs: s.mtime, kind };
    },
    realpath: (uri) => node.realpath(uri),
    list: async (uri) => (await vscode.workspace.fs.readDirectory(vscode.Uri.parse(uri))).map(([name, t]) => ({ name, kind: t & vscode.FileType.File ? "file" as const : t & vscode.FileType.Directory ? "directory" as const : "other" as const })),
    caseInsensitive: node.caseInsensitive,
    pathSep: node.pathSep,
  };
}

/** Tells the sanitizer of messages and logs which folders to mask whole: the home directory, the extension's and the workspace's. */
function nameDiagnosticFolders(context: vscode.ExtensionContext): void {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
  setDiagnosticFolders([os.homedir(), context.extensionUri.fsPath, context.globalStorageUri.fsPath, ...folders]);
}

/** How long closing the window waits for what the workspace started to stop. VS Code ends the extension host about five seconds after asking. */
const SHUTDOWN_MS = 4500;

let shutdown: (() => Promise<void>) | undefined;

/** Stops everything the workspace runtime started and closes its stores; resolves when that is done or its time is up. */
export async function deactivateWorkspace(): Promise<void> {
  await shutdown?.();
  shutdown = undefined;
}

/** Workspace runtime. Runs in the host that owns the project (local, SSH, WSL or container). */
export function createWorkspaceRuntime(context: vscode.ExtensionContext): WorkspaceHost {
  nameDiagnosticFolders(context);
  // Bundled as CommonJS, so `require` is available at runtime.
  const nodeRequire = typeof require === "function" ? require : createRequire(__filename);
  const native = loadNative(context.extensionUri.fsPath, context.globalStorageUri.fsPath, IDENTITY, {
    load: (file) => nodeRequire(file) as unknown,
    platform: process.platform,
    arch: process.arch,
  });
  // WebAssembly grammars live in the extension's private storage on the host that parses (never in the project).
  native.api?.astSetGrammarDir(path.join(context.globalStorageUri.fsPath, "grammars"));
  const grammarFetch = nodeGrammarFetch();
  // One memory database per workspace identity, kept in the extension's private global storage (never in the project).
  const memoryHandles = new Map<string, MemoryHandle>();
  const openMemory = (identity: string): MemoryHandle | undefined => {
    const api = native.api;
    if (!api || !/^[A-Za-z0-9:_-]{1,128}$/.test(identity)) return undefined;
    let h = memoryHandles.get(identity);
    if (!h) {
      const dir = path.join(context.globalStorageUri.fsPath, "memory");
      mkdirSync(dir, { recursive: true });
      h = new api.MemoryStore(path.join(dir, `${identity.replace(/:/g, "_")}.sqlite`), identity);
      memoryHandles.set(identity, h);
    }
    return h;
  };
  // One work-plan database per workspace identity, in the same private storage.
  const planHandles = new Map<string, PlanHandle>();
  const openPlans = (identity: string): PlanHandle | undefined => {
    const api = native.api;
    if (!api?.PlanStore || !/^[A-Za-z0-9:_-]{1,128}$/.test(identity)) return undefined;
    let h = planHandles.get(identity);
    if (!h) {
      const dir = path.join(context.globalStorageUri.fsPath, "plans");
      mkdirSync(dir, { recursive: true });
      h = new api.PlanStore(path.join(dir, `${identity.replace(/:/g, "_")}.sqlite`), identity);
      planHandles.set(identity, h);
    }
    return h;
  };
  // Runtime programs (Bun, and Python for a machine without one) are downloaded on this host into private storage, never bundled and never in the project.
  const read = (): RuntimeSettingsReading => readRuntimeSettings((key, fallback) => vscode.workspace.getConfiguration("codemcp").get(key, fallback));
  let reading = read();
  const assets = createAssetManager({
    root: path.join(context.globalStorageUri.fsPath, "assets"),
    allowNetwork: () => reading.settings.autoDownload,
    autoUpdate: (id) => (id === "bun" || id === "python" ? reading.settings[id].enabled : true),
  });
  setActiveAssetManager(assets);
  const provisioning = new AbortController();
  // Retained Python and Bun kernels; every kernel stops with the workspace activation and with this host.
  const evalHost = createEvalHost({
    storageDir: path.join(context.globalStorageUri.fsPath, "scratch"),
    extensionDir: context.extensionUri.fsPath,
    assets,
    workspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath),
    isTrusted: () => vscode.workspace.isTrusted,
    python: { configured: () => (reading.settings.python.interpreter === "" ? undefined : { path: reading.settings.python.interpreter, scope: "user" }) },
    enabled: (runtime) => reading.settings[runtime].enabled,
  });
  const ownInterpreters = new InterpreterResolver();
  // Answers for the trust the workspace has right now: before it is granted, no interpreter inside the project is started.
  const hasOwnPython = async (): Promise<boolean> =>
    reading.settings.python.interpreter !== "" ||
    (await ownInterpreters.resolve({ env: process.env, roots: (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath), trustWorkspace: vscode.workspace.isTrusted })).ok;
  // The first application sets the Bun channel before anything is installed; later ones follow the settings live.
  let applied = reading.settings;
  void applyRuntimeSettings({ assets, eval: evalHost, hasOwnPython }, applied, undefined).then(() => {
    startBackgroundProvisioning(assets, { signal: provisioning.signal, ids: applied.bun.enabled ? ["bun"] : [] });
    if (applied.python.enabled) void provisionPython(assets, hasOwnPython, provisioning.signal);
  });
  const settingsWatch = vscode.workspace.onDidChangeConfiguration((e) => {
    if (!e.affectsConfiguration("codemcp.eval") && !e.affectsConfiguration("codemcp.assets")) return;
    const before = applied;
    reading = read();
    applied = reading.settings;
    void applyRuntimeSettings({ assets, eval: evalHost, hasOwnPython }, applied, before);
  });
  // The project's own environment counts from here on, so what was found without it is looked at again.
  const trustWatch = vscode.workspace.onDidGrantWorkspaceTrust(() => {
    evalHost.forgetProbes();
    if (applied.python.enabled) void provisionPython(assets, hasOwnPython, provisioning.signal);
  });
  // The gateway binary doubles as the isolated shell worker; it is the one shipped for THIS host's platform.
  const workerPath = path.join(context.extensionUri.fsPath, "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
  const host = new WorkspaceHost({
    shellWorker: existsSync(workerPath) ? workerPath : undefined,
    eval: evalHost,
    assets,
    runtimeSettings: () => reading,
    logSettings: () => {
      const c = vscode.workspace.getConfiguration("codemcp");
      const hours = c.get<number>("logs.retentionHours", 24);
      return { enabled: c.get<unknown>("logs.enabled") === true, autoCleanup: c.get<unknown>("logs.autoCleanup") === true, logInput: c.get<unknown>("logs.logInput") === true, retentionMs: (Number.isFinite(hours) ? Math.min(168, Math.max(1, hours)) : 24) * 60 * 60_000 };
    },
    identity: IDENTITY,
    grammarFetch: () => (vscode.workspace.getConfiguration("codemcp").get<unknown>("ast.downloadGrammars") === true ? grammarFetch : undefined),
    native,
    now: () => Date.now(),
    files: vscodeFileAccess(),
    editor: vscodeEditor(context.subscriptions),
    home: os.homedir(),
    capabilitiesEnabled: () => vscode.workspace.getConfiguration("codemcp").get<unknown>("capabilities.enabled") === true,
    scratch: path.join(context.globalStorageUri.fsPath, "scratch"),
    memory: (identity) => openMemory(identity),
    plans: (identity) => openPlans(identity),
    facts: {
      remoteName: vscode.env.remoteName ?? null,
      platform: process.platform,
      arch: process.arch,
      isTrusted: () => vscode.workspace.isTrusted,
      workspaceFolderCount: () => vscode.workspace.workspaceFolders?.length ?? 0,
      workspaceRoots: () =>
        (vscode.workspace.workspaceFolders ?? []).map((f) => ({ name: f.name, uri: f.uri.toString(), scheme: f.uri.scheme, authority: f.uri.authority, index: f.index })),
    },
  });
  let stopped: Promise<void> | undefined;
  // VS Code disposes the subscriptions while `deactivate` may still be waiting, so both share one shutdown.
  const stop = (): Promise<void> =>
    (stopped ??= (async () => {
      provisioning.abort();
      assets.dispose();
      setActiveAssetManager(undefined);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([host.unbind(), new Promise<void>((r) => { timer = setTimeout(r, SHUTDOWN_MS); })]);
      clearTimeout(timer);
      host.dispose();
      for (const h of memoryHandles.values()) h.close();
      memoryHandles.clear();
      for (const h of planHandles.values()) h.close();
      planHandles.clear();
    })());
  shutdown = stop;
  context.subscriptions.push(
    settingsWatch,
    trustWatch,
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      nameDiagnosticFolders(context);
      host.foldersChanged();
    }),
    { dispose: () => void stop() },
  );
  return host;
}
