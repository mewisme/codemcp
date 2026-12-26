// VS Code wiring of the capability files and commands: when definitions are sent to the gateway, what is watched, where
// credentials are kept, and the commands behind the Capabilities page.
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import type { DiscoveryRoot } from "../workspace/capabilities/discovery.js";
import { applyGitExclude, previewGitExclude } from "../workspace/capabilities/git-exclude.js";
import { globalConfigDir } from "../workspace/capabilities/layout.js";
import { caseInsensitiveFs } from "../workspace/capabilities/read.js";
import { watchSources, type Disposable, type WatchHost } from "../workspace/capabilities/watcher.js";
import { parseInstalledBundles, parseLocks, parseSnapshot, type CapBundle, type CapLock, type CapSnapshot } from "./capabilities-model.js";
import { CapabilityCredentials, type CredentialName } from "./capability-credentials.js";
import { CapabilityFlows } from "./capability-flows.js";
import { CapabilitySync, EffectiveRelay } from "./capability-sync.js";
import type { Coordination } from "./coordination.js";
import { askInput, confirmPick, pickItem, vscodeFlowUi } from "./flow-vscode.js";

const roots = (): DiscoveryRoot[] => (vscode.workspace.workspaceFolders ?? []).map((f) => ({ index: f.index, name: f.name, path: f.uri.scheme === "file" ? f.uri.fsPath : null }));

const watchHost: WatchHost = {
  watch(base, glob, changed) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
    const on = (uri: vscode.Uri): void => changed(uri.fsPath);
    watcher.onDidCreate(on);
    watcher.onDidChange(on);
    watcher.onDidDelete(on);
    return watcher;
  },
};

const samePath = (a: string, b: string): boolean => (caseInsensitiveFs ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

async function excludeLocalConfig(log: (line: string) => void): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage(t("capabilities.exclude.untrusted"));
    return;
  }
  const local = roots().flatMap((r) => (r.path === null ? [] : [{ label: r.name, path: r.path }]));
  const root = local.length > 1 ? await pickItem(local, { placeHolder: t("capabilities.exclude.pick_root") }) : local[0];
  if (!root) {
    if (local.length === 0) void vscode.window.showInformationMessage(t("capabilities.exclude.no_folder"));
    return;
  }
  const signal = new AbortController().signal;
  try {
    const preview = await previewGitExclude(root.path, signal);
    if (preview.state === "notGit") {
      void vscode.window.showInformationMessage(t("capabilities.exclude.not_git", { name: root.label }));
      return;
    }
    const tracked = preview.tracked.length > 0 ? t("capabilities.exclude.tracked", { files: preview.tracked.map((p) => basename(p)).join(", ") }) : "";
    if (preview.ignored) {
      void vscode.window.showInformationMessage([t("capabilities.exclude.already", { name: root.label }), tracked].filter(Boolean).join(" "));
      return;
    }
    const detail = [t("capabilities.exclude.detail", { rule: preview.rule, path: preview.excludePath }), preview.shared ? t("capabilities.exclude.shared") : "", tracked].filter(Boolean).join("\n\n");
    if (!(await confirmPick(t("capabilities.exclude.title", { name: root.label }), detail, t("capabilities.exclude.confirm")))) return;
    await applyGitExclude(root.path, preview, signal);
    void vscode.window.showInformationMessage(t("capabilities.exclude.done", { name: root.label }));
  } catch (e) {
    const detail = sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));
    log(`git exclude failed: ${detail}`);
    void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what: t("capabilities.exclude.action"), detail }));
  }
}

/** What only this window knows about the servers: stored credentials (names and problems, never a value) and lockfile entries. */
export interface CapabilitySecretFacts { saved: string[]; issues: { alias: string; why: string }[]; locks?: CapLock[]; bundles?: CapBundle[]; enabled?: boolean }

const enabled = (): boolean => vscode.workspace.getConfiguration("codemcp").get<boolean>("capabilities.enabled", true);

export function registerCapabilities(context: vscode.ExtensionContext, coordination: Coordination, host: (method: string, payload: Record<string, unknown>) => Promise<unknown>, log: (line: string) => void, changed: () => void): { secretFacts(): CapabilitySecretFacts } {
  const globalDir = () => globalConfigDir(process.env, homedir());
  const request = (method: string, payload: Record<string, unknown>): Promise<unknown> => coordination.request(method, payload);
  const attached = (): boolean => coordination.view().state !== "unknown";
  const effective = new EffectiveRelay({ request, host, log });
  let locks: CapLock[] = [];
  let bundles: CapBundle[] = [];
  const sync = new CapabilitySync({
    request, roots, trusted: () => vscode.workspace.isTrusted, enabled, globalDir, log,
    synced: (sources) => {
      const next = parseLocks(sources.files);
      const installed = parseInstalledBundles(sources.files);
      if (JSON.stringify([next, installed]) !== JSON.stringify([locks, bundles])) {
        locks = next;
        bundles = installed;
        changed();
      }
      void effective.refresh();
    },
  });
  const snapshot = async (): Promise<CapSnapshot> => {
    const parsed = parseSnapshot(await request("capabilities.snapshot", {}));
    if (!parsed) throw new ProtocolError("Internal", t("capabilities.unreadable_snapshot"));
    return parsed;
  };
  const credentials = new CapabilityCredentials({
    secrets: context.secrets,
    names: {
      load: () => context.globalState.get<CredentialName[]>("codemcp.capability.credentialNames", []),
      save: (names) => context.globalState.update("codemcp.capability.credentialNames", [...names]),
    },
    request,
    attached,
    servers: async () => (await snapshot()).servers,
    folderOf: (server) => (server.scope === "global" ? undefined : (roots().find((r) => r.index === (server.root ?? 0))?.path ?? undefined)),
    changed,
    log,
  });
  const sendCredentials = (): void => {
    void credentials.sync().catch((e: unknown) => log(`capability credential sync failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`));
  };
  // What a question shows in full lives in read-only documents; a notification asks, so the document stays readable.
  const reviews = new Map<string, string>();
  let reviewed = 0;
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider("codemcp-review", { provideTextDocumentContent: (uri) => reviews.get(uri.path) ?? "" }));
  const review = async (title: string, name: string, text: string, confirm: string): Promise<boolean> => {
    const uri = vscode.Uri.from({ scheme: "codemcp-review", path: `/${++reviewed}/${name}` });
    reviews.set(uri.path, text);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    return (await vscode.window.showInformationMessage(title, confirm)) === confirm;
  };
  const flows = new CapabilityFlows({
    review,
    ui: { ...vscodeFlowUi(), input: askInput },
    trusted: () => vscode.workspace.isTrusted,
    roots,
    globalDir,
    request,
    sync: () => sync.flush(),
    snapshot,
    credentials,
    isDirty: (path) => vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === "file" && samePath(d.uri.fsPath, path)),
    openFile: async (path, offset) => {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
      const at = document.positionAt(offset);
      await vscode.window.showTextDocument(document, { selection: new vscode.Range(at, at) });
    },
    openExternal: async (url) => vscode.env.openExternal(vscode.Uri.parse(url, true)),
    pickBundleFile: async () => (await vscode.window.showOpenDialog({ canSelectMany: false, filters: { JSON: ["json"] }, openLabel: t("ui.control_center.select") }))?.[0]?.fsPath,
    changed,
    log,
  });
  const watch = (): Disposable => watchSources(watchHost, roots().flatMap((r) => r.path ?? []), globalDir().dir, () => sync.schedule());
  let watching = watch();
  let generation: number | undefined;
  const command = (name: string, run: (target: unknown) => Promise<void>): vscode.Disposable => vscode.commands.registerCommand(`codemcp.capabilities.${name}`, run);
  context.subscriptions.push(
    sync,
    { dispose: () => watching.dispose() },
    coordination.onLink((up) => {
      if (up) void sync.flush().then(sendCredentials);
      else credentials.linkLost();
    }),
    coordination.onGatewayEvent((method, payload) => {
      if (method === "capabilities.tokens") {
        if (typeof payload["alias"] !== "string" || typeof payload["credentialRef"] !== "string") return;
        void credentials.updateTokens(payload["alias"], payload["credentialRef"], payload["tokens"]).catch((e: unknown) => log(`capability tokens not saved: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`));
        return;
      }
      if (method !== "capabilities.changed") return;
      sendCredentials();
      void effective.refresh();
      changed();
    }),
    context.secrets.onDidChange((e) => {
      if (!e.key.startsWith("codemcp.capability.")) return;
      credentials.linkLost();
      sendCredentials();
    }),
    coordination.onDidChange(() => {
      const next = coordination.heldLease()?.generation;
      if (next !== undefined && next !== generation) sync.schedule();
      generation = next;
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => sync.schedule()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("codemcp.capabilities.enabled")) return;
      changed();
      void sync.flush();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      watching.dispose();
      watching = watch();
      sync.schedule();
    }),
    vscode.commands.registerCommand("codemcp.capabilities.excludeLocalConfig", () => excludeLocalConfig(log)),
    command("addServer", () => flows.add()),
    command("importServers", () => flows.import()),
    command("editServer", (alias) => flows.change(alias, "edit")),
    command("overrideServer", (alias) => flows.change(alias, "override")),
    command("enableServer", (alias) => flows.change(alias, "enable")),
    command("disableServer", (alias) => flows.change(alias, "disable")),
    command("removeServer", (alias) => flows.change(alias, "remove")),
    command("openSource", (alias) => flows.openSource(alias)),
    command("trustServer", (alias) => flows.trust(alias, true)),
    command("revokeServer", (alias) => flows.trust(alias, false)),
    command("connectServer", (alias) => flows.connection(alias, "connect")),
    command("disconnectServer", (alias) => flows.connection(alias, "disconnect")),
    command("refreshServer", (alias) => flows.connection(alias, "refresh")),
    command("setCredential", (alias) => flows.setCredential(alias)),
    command("clearCredential", (alias) => flows.clearCredential(alias)),
    command("authorize", (alias) => flows.authorize(alias)),
    command("signOut", (alias) => flows.signOut(alias)),
    command("trustDefinition", (key) => flows.trustDefinition(key, true)),
    command("revokeDefinition", (key) => flows.trustDefinition(key, false)),
    command("openDefinition", (key) => flows.openDefinition(key)),
    command("selectProfile", () => flows.selectProfile()),
    command("searchCatalog", () => flows.catalog()),
    command("applyBundle", (key) => flows.bundle(key)),
    command("applyBundleFile", () => flows.bundle(null)),
    command("removeBundle", (key) => flows.removeBundle(key)),
    command("lockServer", (alias) => flows.lock(alias)),
    command("disableForSession", (alias) => flows.session(alias, true)),
    command("enableForSession", (alias) => flows.session(alias, false)),
  );
  return { secretFacts: () => ({ saved: credentials.saved(), issues: credentials.issues(), locks, bundles, enabled: enabled() }) };
}
