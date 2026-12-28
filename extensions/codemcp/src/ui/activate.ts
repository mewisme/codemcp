import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BRIDGE_COMMANDS } from "@codemcp/protocol";
import { chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic, type FolderUri } from "@codemcp/protocol";
import { askInput, confirmPick, pickItem } from "./flow-vscode.js";
import { mayActivateHere, type SwitchQuestion } from "./switch-confirm.js";
import { Approvals } from "./approvals.js";
import { createApprovalPrompt } from "./approval-detail.js";
import { vscodeApprovalUi } from "./approval-vscode.js";
import { SnapshotRegistry } from "./approval-preview.js";
import { registerApprovalPreviews } from "./approval-preview-vscode.js";
import { registerHelpGuides } from "./help-guides.js";
import { approvalInfo, parseRunDetail } from "./subagent.js";
import { OAuthConsent } from "./oauth-consent.js";
import { OAuthRebind } from "./oauth-rebind.js";
import { parseChanged, TelegramClient } from "./telegram.js";
import { EndpointCredentials } from "./endpoint-credentials.js";
import { registerLocalData } from "./local-data-vscode.js";
import { TELEGRAM_TOKEN_SECRET, TelegramCredential } from "./telegram-credential.js";
import { PairingFeed } from "./telegram-pairing.js";
import { TelegramReview } from "./telegram-review.js";
import { vscodeReviewUi } from "./telegram-vscode.js";
import { vscodeConsentUi, vscodeRebindUi } from "./oauth-vscode.js";
import { deactivateFlow, reconcileFlow, stopEligibleAndDeactivate, workEndedBySwitch } from "./operations-flow.js";
import { BridgeClient } from "./bridge.js";
import { aboutFacts, IDENTITY } from "./build.js";
import { Coordination } from "./coordination.js";
import { TraceFeed } from "./trace-feed.js";
import { registerTrace } from "./trace-vscode.js";
import { cachedStateDir, resolveStateDir } from "./endpoint.js";
import { environmentId, environmentName } from "./environment.js";
import { GatewayFollower, Runtime } from "./runtime.js";
import { computeOverall, type Snapshot } from "./status.js";
import { GatewaySupervisor } from "./supervisor.js";
import { CloudflareTunnels, deleteTokenWithConfirm, setTokenFromDialog, type NamedSettings } from "./cloudflare.js";
import { parseAuthSnapshot } from "./auth-policy.js";
import { copyMcpUrl, isMcpChannel } from "./presentation/mcp-url.js";
import { LocalHttp, type LocalDescriptor } from "./local-http.js";
import { McpMode, type McpModeName } from "./mcp-mode.js";
import { RELEASES } from "../releases.js";
import { WaitSetting } from "./wait-setting.js";
import { WhatsNew } from "./whats-new.js";
import { registerWhatsNew } from "./whats-new-vscode.js";
import { registerManagement } from "./manage.js";
import { registerPlans } from "./plans-vscode.js";
import { projectStoreHost } from "./project-stores.js";
import { registerProblems } from "./problems-vscode.js";
import { registerTelemetry } from "./telemetry-vscode.js";
import { assetEvent } from "./telemetry.js";
import { heldElsewhere, onAttach, OwnSettings, type Push } from "./own-settings.js";
import { OpenAiTunnel, setupOpenAi } from "./tunnel.js";
import { tunnelCommands } from "./tunnel-commands.js";
import { CAMOUFOX, createAssetManager } from "../workspace/assets/index.js";
import { CamoufoxAssets } from "./camoufox-assets.js";
import { BrowserViewers } from "./browser-viewer-vscode.js";
import { registerPanels } from "./panels.js";
import { StatusBar } from "./view.js";
import { switchOn } from "./switch-on.js";
import { t } from "../i18n.js";
import { applyLanguage, displayLanguage } from "./language.js";
import type { GatewayLink } from "../workspace/eval/bridge.js";
import { FormHost } from "./forms/host.js";
import { watchVisualFixture } from "./presentation/fixture.js";
import { registerCapabilities } from "./capability-vscode.js";
import { setWebviewDevOrigin } from "./webview-dev.js";
import { testBackend, type BrowserSettingsDeps } from "./browser-settings.js";

let runtime: Runtime | undefined;

/** SecretStorage key of the OpenAI tunnel API key. */
const OPENAI_KEY_SECRET = "codemcp.openai.tunnelKey";
/** SecretStorage key of the Cloudflare Named Tunnel run token. */
const CF_TOKEN_SECRET = "codemcp.cloudflare.namedToken";

function folders(): FolderUri[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => ({ scheme: f.uri.scheme, authority: f.uri.authority, path: f.uri.path }));
}

function problem(e: unknown): string {
  return sanitizeDiagnostic(e instanceof ProtocolError || e instanceof Error ? e.message : t("common.request_failed"));
}

/** What the UI side needs from the workspace runtime that lives in the same extension host. */
export interface WorkspaceEndpoint {
  handle(frame: unknown): unknown;
  /** Gives the workspace host this window's own gateway connection (the capability bridge of eval cells). Undone by disposing. */
  attachGateway?(link: GatewayLink): { dispose(): void };
}

/**
 * UI side. Attaches to (or starts) this host's gateway, coordinates activation and shows status. The workspace runtime
 * is in the same extension host, so the typed envelope goes to it directly: there is no command to discover or impersonate.
 */
export async function activateUi(context: vscode.ExtensionContext, workspace: WorkspaceEndpoint, hadStorage: boolean): Promise<void> {
  const channel = vscode.window.createOutputChannel("CodeMCP", { log: true });
  const log = (line: string): void => channel.info(sanitizeDiagnostic(line));
  const windowInstanceId = randomUUID();

  const bridge = new BridgeClient(
    {
      executeCommand: async (command, ...args) => {
        if (command !== BRIDGE_COMMANDS.hello && command !== BRIDGE_COMMANDS.call) throw new ProtocolError("TransportUnavailable", "unknown workspace entry");
        return workspace.handle(args[0]);
      },
      getCommands: async () => [BRIDGE_COMMANDS.hello, BRIDGE_COMMANDS.call],
      now: () => Date.now(),
      newId: () => randomUUID(),
      newSecret: () => randomBytes(32).toString("hex"),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    IDENTITY,
    windowInstanceId,
  );
  const binary = join(context.extensionUri.fsPath, "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
  // VSIX archives do not reliably preserve the executable bit on Linux/macOS, and the state directory is asked of the binary itself.
  if (process.platform !== "win32") {
    try { chmodSync(binary, 0o755); } catch { /* read-only install: starting it will report the failure */ }
  }
  const stateDir = cachedStateDir(() => resolveStateDir(binary));
  const waitSetting = new WaitSetting({
    global: (key) => vscode.workspace.getConfiguration("codemcp").inspect(key)?.globalValue,
    update: async (key, value) => vscode.workspace.getConfiguration("codemcp").update(key, value, vscode.ConfigurationTarget.Global),
    log,
  });
  const supervisor = new GatewaySupervisor({
    stateDir,
    gatewayBinary: binary,
    identity: IDENTITY,
    windowInstanceId,
    editor: vscode.env.appName,
    // The storage folder is one per installation and profile, exactly like the user settings.
    editorId: createHash("sha256").update(context.globalStorageUri.toString()).digest("hex").slice(0, 32),
    log,
    env: () => {
      // Only the window that starts the gateway decides: it keeps these values until it ends, whatever other windows have set.
      const ms = String(waitSetting.seconds() * 1000);
      return { ...process.env, CODEMCP_APPROVAL_TIMEOUT_MS: ms, CODEMCP_TRANSFER_DEADLINE_MS: ms };
    },
  });
  const hooksTelegram: { changed?: () => void; pairing?: () => void } = {};
  const hooksEndpoints: { changed?: () => void } = {};
  const hooksCapabilities: { changed?: () => void } = {};
  let testDecision: "allowOnce" | "deny" | undefined; // set only through the non-production test hook below
  const approvals: { current?: Approvals } = {};
  const previews = new SnapshotRegistry();
  context.subscriptions.push(registerApprovalPreviews(previews), registerHelpGuides());
  const hooks: { facts?: () => void } = {};
  const oauth: { consent?: OAuthConsent; rebind?: OAuthRebind } = {};
  const coordination = new Coordination({
    windowInstanceId,
    editor: vscode.env.appName,
    environment: () => environmentId(folders()),
    environmentName: () => environmentName(folders(), vscode.env.remoteName),
    label: () => vscode.workspace.name ?? "(no folder)",
    folders,
    bridgeCall: (method, payload, timeoutMs) => bridge.call(method, payload, timeoutMs),
    withdraw: (id) => approvals.current?.withdraw(id) ?? false,
    withdrawRebind: (id) => oauth.rebind?.withdraw(id) ?? false,
    approve: (payload) => (approvals.current ? approvals.current.handle(payload) : Promise.reject(new ProtocolError("ApprovalDenied", "approvals are not ready"))),
    oauthConsent: async (payload) => {
      if (!oauth.consent) throw new ProtocolError("ApprovalDenied", "OAuth consent is not ready");
      return { ...(await oauth.consent.present(payload)) };
    },
    oauthRebind: async (payload) => {
      if (!oauth.rebind) throw new ProtocolError("ApprovalDenied", "OAuth is not ready");
      return { ...(await oauth.rebind.present(payload)) };
    },
    log,
  });
  // The capability bridge of eval cells asks the gateway over this window's own connection (never a command others can call).
  if (workspace.attachGateway) context.subscriptions.push(workspace.attachGateway({ request: (method, payload, timeoutMs) => coordination.request(method, payload, timeoutMs) }));
  oauth.consent = new OAuthConsent({
    now: () => Date.now(),
    ui: vscodeConsentUi(context.extensionUri),
    current: (req) => { const l = coordination.heldLease(); return l !== undefined && l.generation === req.generation && l.workspaceIdentity === req.workspaceIdentity; },
    where: () => ({ workspace: vscode.workspace.name ?? t("ui.activate.no_folder"), remote: vscode.env.remoteName ? t("ui.activate.remote_remotename", { remoteName: vscode.env.remoteName }) : t("common.local") }),
    log,
  });
  oauth.rebind = new OAuthRebind({
    now: () => Date.now(),
    ui: vscodeRebindUi(context.extensionUri),
    current: (req) => { const l = coordination.heldLease(); return l !== undefined && l.generation === req.generation && l.workspaceIdentity === req.workspaceIdentity; },
    where: () => ({ workspace: vscode.workspace.name ?? t("ui.activate.no_folder"), remote: vscode.env.remoteName ? t("ui.activate.remote_remotename", { remoteName: vscode.env.remoteName }) : t("common.local") }),
    log,
  });
  // Telegram: the token lives in secret storage and is re-sent on every gateway link; the live pairing code is held apart from the shared
  // state; pairing requests are reviewed on a dedicated page (rules in telegram-review.ts).
  const telegramClient = new TelegramClient((method, payload) => coordination.request(method, payload));
  const linkAttached = (): boolean => coordination.view().state !== "unknown";
  // The API keys and header values of model endpoints: secret storage here, gateway memory there, re-sent on every link.
  const endpointCredentials = new EndpointCredentials({
    secrets: { get: async (k) => context.secrets.get(k), store: async (k, v) => context.secrets.store(k, v), delete: async (k) => context.secrets.delete(k) },
    gateway: (method, payload) => coordination.request(method, payload),
    attached: linkAttached,
    changed: () => hooksEndpoints.changed?.(),
    log: (line) => log(line),
    orphans: {
      load: () => context.globalState.get<string[]>("codemcp.endpoint.orphanSecrets", []),
      save: (keys) => context.globalState.update("codemcp.endpoint.orphanSecrets", [...keys]),
    },
    undelivered: {
      load: () => context.globalState.get<string[]>("codemcp.endpoint.undeliveredSecrets", []),
      save: (keys) => context.globalState.update("codemcp.endpoint.undeliveredSecrets", [...keys]),
    },
  });
  const telegramCredential = new TelegramCredential({
    secrets: {
      get: async () => context.secrets.get(TELEGRAM_TOKEN_SECRET),
      store: async (v) => context.secrets.store(TELEGRAM_TOKEN_SECRET, v),
      delete: async () => context.secrets.delete(TELEGRAM_TOKEN_SECRET),
    },
    client: telegramClient,
    attached: linkAttached,
    changed: () => hooksTelegram.changed?.(),
    log,
  });
  const pairingFeed = new PairingFeed({
    client: telegramClient,
    attached: linkAttached,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    changed: () => hooksTelegram.pairing?.(),
    log,
  });
  const telegramReview = new TelegramReview({
    windowId: windowInstanceId,
    client: telegramClient,
    ui: vscodeReviewUi(context.extensionUri),
    now: () => Date.now(),
    log,
    settled: () => hooksTelegram.changed?.(),
  });
  approvals.current = new Approvals({
    now: () => Date.now(),
    trusted: async () => (await bridge.call("status", {}, 5000))["trusted"] === true,
    lease: () => coordination.heldLease(),
    log,
    prompt: createApprovalPrompt({
      now: () => Date.now(),
      ui: vscodeApprovalUi(context.extensionUri, previews),
      previews,
      // The gateway cannot see host-side proposals and plans, so the prompt asks the workspace host what a request is about.
      fetchSubject: (kind, id) => bridge.call("inspect.subject", { kind, id }, 8000),
      // The shell commands run in and a proposal's before/after files are known only to the host that will run the call.
      inspectPreview: (payload) => bridge.call("inspect.approvalPreview", payload, 8000),
      // A subagent run asks through the same prompt: the page says which run it is from what the gateway knows of it.
      subagentRun: async (runId) => approvalInfo(parseRunDetail(await coordination.request("subagent.run", { runId }))),
      current: (req) => { const l = coordination.heldLease(); return l !== undefined && l.generation === req.generation && l.workspaceIdentity === req.workspaceIdentity; },
      where: () => ({ workspace: vscode.workspace.name ?? t("ui.activate.no_folder"), remote: vscode.env.remoteName ? t("ui.activate.remote_remotename", { remoteName: vscode.env.remoteName }) : t("common.local") }),
      testDecision: () => testDecision,
      log,
    }),
  });
  const rt = new Runtime({
    bridge,
    supervisor,
    coordination,
    identity: IDENTITY,
    folders: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.name),
    workspaceName: () => vscode.workspace.name,
    companionTimeoutMs: () => 5_000,
    healthIntervalMs: 30_000,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    log,
  });
  runtime = rt;

  const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration("codemcp");
  /** What the owner set in this editor; undefined while a setting only has its default. */
  const own = (key: string): unknown => cfg().inspect(key)?.globalValue;
  const tunnel = new OpenAiTunnel({
    secrets: {
      get: async () => context.secrets.get(OPENAI_KEY_SECRET),
      store: async (v) => context.secrets.store(OPENAI_KEY_SECRET, v),
      delete: async () => context.secrets.delete(OPENAI_KEY_SECRET),
    },
    settings: { tunnelId: () => cfg().get<string>("openai.tunnelId", ""), enabled: () => switchOn(cfg(), "openai.enabled"), off: () => own("openai.enabled") === false },
    request: (method, payload) => coordination.request(method, payload),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  });
  const namedSettings = (): NamedSettings => ({
    enabled: switchOn(cfg(), "cloudflare.named.enabled"),
    hostname: cfg().get<string>("cloudflare.named.hostname", ""),
    authMode: cfg().get<string>("cloudflare.named.authMode", "access") === "oauth" ? "oauth" : "access",
    teamDomain: cfg().get<string>("cloudflare.named.teamDomain", ""),
    audience: cfg().get<string>("cloudflare.named.audience", ""),
    allowedCallers: cfg().get<string[]>("cloudflare.named.allowedCallers", []),
    scopes: cfg().get<string[]>("cloudflare.named.scopes", ["read"]),
    allowedOrigins: cfg().get<string[]>("cloudflare.named.allowedOrigins", []),
  });
  /** The pid of the attached gateway: everything it holds in memory is gone when this changes. */
  const attachment = (): string | undefined => { const l = rt.snapshot().link; return l.state === "attached" ? String(l.pid) : undefined; };
  const cloudflare = new CloudflareTunnels({
    secrets: {
      get: async () => context.secrets.get(CF_TOKEN_SECRET),
      store: async (v) => context.secrets.store(CF_TOKEN_SECRET, v),
      delete: async () => context.secrets.delete(CF_TOKEN_SECRET),
    },
    settings: namedSettings,
    namedOff: () => own("cloudflare.named.enabled") === false,
    attachment,
    request: (method, payload) => coordination.request(method, payload),
    log,
  });
  /** The private descriptor the gateway publishes only while Local MCP HTTP is on. */
  const readDescriptor = async (): Promise<LocalDescriptor | undefined> => {
    try {
      const ep = JSON.parse(await readFile(join(await stateDir(), "mcp-endpoint.json"), "utf8")) as { url?: unknown; token?: unknown };
      return typeof ep.url === "string" ? { url: ep.url, ...(typeof ep.token === "string" ? { token: ep.token } : {}) } : undefined;
    } catch {
      return undefined;
    }
  };
  const localHttp = new LocalHttp({
    setting: () => switchOn(cfg(), "localHttp.enabled"),
    chosen: () => own("localHttp.enabled") !== undefined,
    update: async (enabled) => cfg().update("localHttp.enabled", enabled, vscode.ConfigurationTarget.Global),
    attachment,
    request: (method, payload) => coordination.request(method, payload),
    descriptor: readDescriptor,
    log,
  });
  const mcpModeSetting = (): McpModeName => (cfg().get<string>("mcp.mode", "code") === "direct" ? "direct" : "code");
  const mcpMode = new McpMode({
    requested: mcpModeSetting,
    explicit: () => own("mcp.mode") !== undefined,
    attachment,
    request: (method, payload) => coordination.request(method, payload),
    log,
  });
  const syncMcpMode = (): void => { void mcpMode.sync().catch((err: unknown) => log(`MCP tool mode sync failed: ${problem(err)}`)); };
  const syncLocalHttp = (push: Push = "attach"): void => { void localHttp.sync(push).catch((err: unknown) => log(`local MCP HTTP sync failed: ${problem(err)}`)); };
  const manifest = context.extension.packageJSON as { version: string; repository: { url: string } };
  const whatsNew = new WhatsNew({ store: context.globalState, version: manifest.version, hadStorage, releases: RELEASES });
  const snapshot = (): Snapshot => ({ ...rt.snapshot(), openai: tunnel.view(), cloudflare: cloudflare.view(), localHttp: localHttp.view(), mcp: mcpMode.view(), whatsNew: whatsNew.view(), pendingApprovals: approvals.current?.pending ?? 0 });
  const answered = (what: string, sync: Promise<boolean>): Promise<boolean> => sync.catch((err: unknown) => { log(`${what} failed: ${problem(err)}`); return true; });
  const openaiFollower = new GatewayFollower(attachment, (why) => answered("tunnel sync", tunnel.sync(why)));
  const cloudflareFollower = new GatewayFollower(attachment, async (why) => {
    if (!(await answered("cloudflare sync", cloudflare.sync(why)))) return false;
    // OAuth waits for the Named Tunnel settings: it uses the Named Tunnel when one is set up in OAuth mode and starts a Quick Tunnel
    // only otherwise, so it is asked to start (idempotent) after the Named Tunnel sync, never before.
    await coordination.request("oauth.ensure", {}).catch((err: unknown) => log(`oauth start failed: ${problem(err)}`));
    void run(t("ui.activate.start_the_quick_tunnel"), async () => {
      const started = await cloudflare.resumeQuick();
      if (started) void announceQuick(started);
      return {};
    });
    return true;
  });
  const followTunnel = (): void => { for (const f of [openaiFollower, cloudflareFollower]) void f.follow(); };

  const browserSettings: BrowserSettingsDeps = {
    gateway: (method, payload) => coordination.request(method, payload),
    ui: {
      info: (m) => void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: m })),
      warn: (m) => void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: m })),
    },
  };

  /** Tells the gateway how private Camoufox sessions start and whether they may reach private networks. */
  let browserSyncedFor = "";
  const ownBrowser = new OwnSettings();
  const syncBrowser = (push: Push = "attach"): void => {
    const link = rt.snapshot().link;
    if (link.state !== "attached") { browserSyncedFor = ""; return; }
    const c = cfg();
    const payload = ownBrowser.pick({
      privateHeadless: { value: c.get<string>("browser.privateMode", "headless") !== "headed", chosen: own("browser.privateMode") !== undefined },
      allowPrivateNetwork: { value: switchOn(c, "browser.allowPrivateNetwork"), chosen: own("browser.allowPrivateNetwork") !== undefined },
    });
    const key = `${link.pid}:${JSON.stringify(payload)}`;
    if (key === browserSyncedFor) return;
    browserSyncedFor = key;
    if (Object.keys(payload).length === 0) return;
    void coordination.request("browser.configure", { ...payload, ...onAttach(push) }).catch((err: unknown) => { browserSyncedFor = ""; log(`browser settings were not applied: ${problem(err)}`); });
  };

  const telemetry = registerTelemetry({ context, request: (method, payload) => coordination.request(method, payload), snapshot: () => rt.snapshot(), log });

  /** Tells the gateway whether this window has the focus and whether the owner wants a system notification for a waiting prompt. */
  let attentionSyncedFor = "";
  const ownAttention = new OwnSettings();
  const syncAttention = (push: Push = "attach"): void => {
    const link = rt.snapshot().link;
    if (link.state !== "attached") { attentionSyncedFor = ""; return; }
    const payload = {
      ...ownAttention.pick({ enabled: { value: switchOn(cfg(), "approvals.notifyWhenUnfocused"), chosen: own("approvals.notifyWhenUnfocused") !== undefined } }),
      focused: vscode.window.state.focused,
    };
    const key = `${link.pid}:${JSON.stringify(payload)}`;
    if (key === attentionSyncedFor) return;
    attentionSyncedFor = key;
    void coordination.request("attention.set", { ...payload, ...onAttach(push) }).catch((err: unknown) => { attentionSyncedFor = ""; log(`notification settings were not applied: ${problem(err)}`); });
  };

  // The browser program (Camoufox) is provisioned here, in the half that owns the gateway: its own manager and storage, separate from
  // the workspace half's Bun manager. The gateway is told where the program is whenever the install or the gateway link changes.
  const browserAssets = createAssetManager({
    root: join(context.globalStorageUri.fsPath, "browser"),
    definitions: [CAMOUFOX],
    allowNetwork: () => switchOn(cfg(), "assets.autoDownload"),
  });
  const browserAssetEvents = browserAssets.onDidChange((e) => {
    const event = assetEvent(e.id, e.status);
    if (event) telemetry.note(event);
  });
  const camoufox = new CamoufoxAssets({
    manager: browserAssets,
    gatewayLink: () => { const l = rt.snapshot().link; return l.state === "attached" ? String(l.pid) : undefined; },
    configureGateway: async (executable, push) => !heldElsewhere(await coordination.request("browser.configure", { camoufoxExecutable: executable, ...onAttach(push) })),
    log,
  });
  context.subscriptions.push(browserAssetEvents, { dispose: () => camoufox.dispose() }, rt.onDidChange(() => { void camoufox.sync(); }));
  camoufox.start();

  // The user's plans and memory: the workspace's and, in a multi-root window, those of each open folder's own store.
  const storeHost = projectStoreHost((method, payload) => bridge.call(method, payload), () => coordination.view().windows.find((w) => w.windowId === windowInstanceId)?.workspaceIdentity ?? undefined, () => coordination.projects());
  registerManagement(context, {
    call: storeHost,
    projects: () => coordination.projects(),
    identity: () => coordination.view().windows.find((w) => w.windowId === windowInstanceId)?.workspaceIdentity ?? undefined,
  });

  // The editable forms: the only ways a form reaches a setting (user level) or a secret (the same SecretStorage keys as before).
  const forms = new FormHost({
    config: {
      inspect: (key) => { const i = cfg().inspect(key); return { default: i?.defaultValue, global: i?.globalValue, workspace: i?.workspaceValue, folder: i?.workspaceFolderValue, effective: cfg().get(key) }; },
      update: (key, value) => Promise.resolve(cfg().update(key, value, vscode.ConfigurationTarget.Global)),
    },
    openaiKeyStored: async () => ((await context.secrets.get(OPENAI_KEY_SECRET)) ?? "").length > 0,
    namedTokenStored: async () => ((await context.secrets.get(CF_TOKEN_SECRET)) ?? "").length > 0,
    trusted: () => vscode.workspace.isTrusted,
    confirm: (title, detail, button) => confirmPick(title, detail, button),
    log,
  });

  // The call history: one live feed per window, fed by the gateway's own event stream (never by polling).
  const feed = new TraceFeed({
    request: (method, payload) => coordination.request(method, payload),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    log,
    tail: {
      find: async (operationId, resourceId) => {
        const logs = ((await bridge.call("inspect.logs", {}))["logs"] as { id: string; ref?: string; operationId?: string; startedAt: number }[] | undefined) ?? [];
        const mine = logs.filter((l) => l.operationId === operationId || (resourceId !== null && l.ref === resourceId));
        return mine.sort((a, b) => b.startedAt - a.startedAt)[0]?.id;
      },
      read: async (id, offset) => {
        const r = await bridge.call("inspect.logRead", { id, offset, maxBytes: 32768 }).catch(() => undefined);
        const info = r?.["info"] as { state?: string } | undefined;
        return r && typeof r["text"] === "string" && typeof r["next"] === "number" ? { text: r["text"], next: r["next"], running: info?.state === "running" } : undefined;
      },
    },
  });
  context.subscriptions.push(
    coordination.onGatewayEvent((method, payload) => { if (method === "trace.events") feed.handle(payload); }),
    coordination.onLink((up) => { if (up) feed.attached(); else feed.detached(); }),
    coordination.onGatewayEvent((method, payload) => {
      if (method !== "telegram.changed") return;
      const ev = parseChanged(payload);
      if (!ev) return;
      hooksTelegram.changed?.();
      void telegramReview.onChanged(ev).catch((err: unknown) => log(`telegram review failed: ${problem(err)}`));
    }),
    coordination.onLink((up) => { if (up) void endpointCredentials.sync().catch((err: unknown) => log(`model endpoint secrets sync failed: ${problem(err)}`)); }),
    coordination.onLink((up) => {
      if (up) {
        void telegramCredential.sync().catch((err: unknown) => log(`telegram token sync failed: ${problem(err)}`));
        // The bot starts in the language of this extension (`codemcp.language`, else the editor's); the gateway applies it only
        // while no language was ever set, so a later choice in the Telegram page is never overridden.
        void telegramClient.configure({ languageDefault: displayLanguage() }).then(() => hooksTelegram.changed?.()).catch((err: unknown) => log(`telegram language init failed: ${problem(err)}`));
        return;
      }
      telegramCredential.linkDown();
      pairingFeed.linkDown();
      telegramReview.cancelAll("gateway detached");
    }),
    { dispose: () => telegramReview.dispose() },
    { dispose: () => feed.dispose() },
  );
  registerTrace(context, { feed, request: (method, payload) => coordination.request(method, payload), log });
  const capabilities = registerCapabilities(context, coordination, (method, payload) => bridge.call(method, payload), log, () => hooksCapabilities.changed?.());

  // The viewer tabs of browser sessions: frames arrive as window-only gateway events and go to the tab of their stream alone.
  const viewers = new BrowserViewers({ extensionUri: context.extensionUri, request: (method, payload) => coordination.request(method, payload), log });
  context.subscriptions.push(
    viewers,
    coordination.onGatewayEvent((method, payload) => { if (method.startsWith("viewer.")) viewers.handleEvent(method, payload); }),
    coordination.onLink((up) => { if (!up) viewers.detached(); }),
  );
  const panels = registerPanels(context, {
    viewer: viewers,
    extensionUri: context.extensionUri,
    forms,
    trace: feed,
    snapshot,
    gateway: (method, payload) => coordination.request(method, payload),
    host: storeHost,
    camoufox,
    identity: () => coordination.view().windows.find((w) => w.windowId === windowInstanceId)?.workspaceIdentity ?? undefined,
    approvals: () => approvals.current,
    oauthConsent: oauth.consent,
    telegram: { client: telegramClient, credential: telegramCredential, pairing: pairingFeed, review: telegramReview },
    endpointCredentials,
    capabilities,
    log,
    onFacts: () => hooks.facts?.(),
    features: () => ({
      remoteName: vscode.env.remoteName,
      appName: vscode.env.appName,
      uiKind: vscode.env.uiKind === vscode.UIKind.Web ? "web" : "desktop",
      about: aboutFacts(context.extension.id, context.extension.packageJSON as unknown, vscode.version),
      trusted: vscode.workspace.isTrusted,
    }),
  });
  hooksTelegram.changed = panels.telegramChanged;
  hooksTelegram.pairing = panels.pairingChanged;
  hooksEndpoints.changed = panels.endpointSecretsChanged;
  hooksCapabilities.changed = panels.capabilitiesChanged;
  // Work plans: the editor files, the review page (the only place a plan is approved) and the commands behind the Plans page.
  registerPlans(context, {
    extensionUri: context.extensionUri,
    host: storeHost,
    gateway: (method, payload) => coordination.request(method, payload),
    identity: () => coordination.view().windows.find((w) => w.windowId === windowInstanceId)?.workspaceIdentity ?? undefined,
    workspaceLabel: () => coordination.view().windows.find((w) => w.windowId === windowInstanceId)?.label ?? t("common.workspace"),
    refresh: () => panels.refreshPlans(),
    log,
  });
  // "Copy prompt for CodeMCP" on diagnostics and stack traces.
  registerProblems(context, { host: (method, payload) => bridge.call(method, payload), isActive: () => coordination.view().role === "holder", log });
  const devOrigin = setWebviewDevOrigin(process.env["CODEMCP_WEBVIEW_DEV"], context.extensionMode !== vscode.ExtensionMode.Production);
  if (process.env["CODEMCP_WEBVIEW_DEV"] !== undefined) log(devOrigin !== undefined ? `webview dev server: pages load from ${devOrigin}` : "webview dev server ignored: a Production build, or not a plain http loopback origin with a port");
  if (context.extensionMode !== vscode.ExtensionMode.Production && process.env["CODEMCP_VISUAL_FIXTURE"]) context.subscriptions.push(watchVisualFixture(process.env["CODEMCP_VISUAL_FIXTURE"], panels.force, panels.stats, log));
  const bar = new StatusBar();
  /** Reconcile has something to do: the workspace is blocked, or the active one has calls whose outcome is unknown. */
  const noteReconcile = (): void => void vscode.commands.executeCommand("setContext", "codemcp.canReconcile", coordination.view().state === "blocked" || panels.unknownOutcomes() > 0);
  const refresh = (): void => {
    panels.refresh();
    bar.update(snapshot(), panels.statusLines());
    // Nothing may stay open on screen for a host or a lease that is gone: the queue answers every pending request Deny.
    if (rt.snapshot().companion.state !== "connected" || !coordination.heldLease()) { approvals.current?.cancelAll(); oauth.consent?.cancelAll("host or lease lost"); oauth.rebind?.cancelAll("host or lease lost"); }
    void vscode.commands.executeCommand("setContext", "codemcp.holdsLease", coordination.view().role === "holder");
    noteReconcile();
    void vscode.commands.executeCommand("setContext", "codemcp.localHttpOn", localHttp.view().enabled);
  };
  hooks.facts = () => { bar.update(snapshot(), panels.statusLines()); noteReconcile(); };
  refresh();

  const run = async (what: string, fn: () => Promise<Record<string, unknown>>): Promise<void> => {
    try {
      const r = await fn();
      if (r["result"] === "waiting") {
        void vscode.window.showInformationMessage(t("ui.activate.codemcp_waiting_for_the_active_window"));
      }
    } catch (e) {
      void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: problem(e) }));
    }
  };

  /** Shows a started Quick Tunnel's address and offers its token, which the gateway returns only once. */
  const announceQuick = async (r: { url: string | undefined; token: string }): Promise<void> => {
    // Without the system token the gateway returns none: the client signs in with its own remote token.
    const copyToken = r.token === "" ? [] : [t("ui.activate.copy_token")];
    const started = r.url ? t("ui.activate.codemcp_quick_tunnel_is_starting_at", { url: r.url }) : t("ui.activate.codemcp_quick_tunnel_is_starting_send");
    const pick = await vscode.window.showInformationMessage(r.token === "" ? `${started} ${t("ui.activate.use_a_remote_bearer_token")}` : started, ...copyToken);
    if (pick !== undefined) await vscode.env.clipboard.writeText(r.token);
  };

  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: problem(e) }));
    }
  };
  const flowDeps = panels.ops;
  const activateHere = async (request?: unknown): Promise<void> => {
    const confirm = ({ holder, work }: SwitchQuestion): Promise<boolean> => confirmPick(
      t("ui.activate.switch_from_window", { window: holder ?? t("presentation.selectors.another_window") }),
      [t("ui.activate.switch_from_window_detail"), ...work].join("\n"),
      work.length > 0 ? t("ui.activate.end_them_and_activate_here") : t("ui.activate.activate_here"),
    );
    if (!(await mayActivateHere(coordination.view(), request, () => workEndedBySwitch(flowDeps), confirm))) return;
    await run(t("ui.activate.activate_this_window"), () => coordination.activate());
  };

  const pick = async (): Promise<void> => {
    const v = coordination.view();
    const items: (vscode.QuickPickItem & { action?: "here" | "none" | "reconcile" | "info" })[] = [
      { label: `${v.role === "holder" ? "$(record)" : "$(circle-large-outline)"} ${t("ui.activate.this_window")}`, description: vscode.workspace.name ?? t("ui.activate.no_folder"), detail: v.role === "holder" ? t("ui.activate.active_mcp_tools_run_in_this") : t("ui.activate.activate_here"), action: "here", picked: v.role === "holder" },
      { label: `${v.state === "none" ? "$(record)" : "$(circle-large-outline)"} ${t("common.none_2")}`, detail: t("ui.activate.no_workspace_is_active_mcp_tools"), action: "none", picked: v.state === "none" },
    ];
    for (const w of v.windows.filter((x) => x.windowId !== v.youId)) {
      items.push({ label: `${w.isHolder ? "$(record)" : "$(circle-large-outline)"} ${w.label}`, description: `${w.environment} · ${w.editor}`, detail: t("ui.activate.another_window_switch_to_it_to"), action: "info" });
    }
    if (v.state === "blocked") items.unshift({ label: t("ui.activate.debug_restart_reconcile_blocked_workspace"), detail: t("ui.activate.confirm_that_the_interrupted_operation_is"), action: "reconcile" });
    const chosen = await pickItem(items, { title: t("ui.activate.codemcp_active_workspace"), placeHolder: t("ui.activate.choose_where_mcp_tools_may_run"), info: (i) => i.action === "info" });
    if (!chosen) return;
    if (chosen.action === "here") await activateHere();
    else if (chosen.action === "none") {
      if (v.role === "holder") await attempt(t("ui.activate.deactivate"), () => deactivateFlow(flowDeps, coordination));
      else void vscode.window.showInformationMessage(t("ui.activate.codemcp_only_the_active_window_can"));
    } else if (chosen.action === "reconcile") {
      await attempt(t("ui.activate.reconcile"), () => reconcileFlow(flowDeps, coordination));
    }
  };

  context.subscriptions.push(
    channel,
    bar,
    rt.onDidChange(refresh),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh), // the name and the folders are shown without a gateway too
    vscode.workspace.onDidChangeWorkspaceFolders(() => void coordination.update().catch((e: unknown) => log(`workspace update failed: ${problem(e)}`))),
    vscode.commands.registerCommand("codemcp.showStatus", async () => {
      const o = computeOverall(snapshot());
      await vscode.window.showInformationMessage(t("ui.activate.codemcp_label_detail", { label: o.label, detail: o.detail }));
    }),
    vscode.commands.registerCommand("codemcp.activateHere", activateHere),
    vscode.commands.registerCommand("codemcp.deactivate", () => attempt(t("ui.activate.deactivate"), () => deactivateFlow(flowDeps, coordination))),
    vscode.commands.registerCommand("codemcp.operations.stopEligibleAndDeactivate", () => attempt(t("ui.activate.stop_what_can_be_stopped_and"), () => stopEligibleAndDeactivate(flowDeps, coordination))),
    vscode.commands.registerCommand("codemcp.reconcile", () => attempt(t("ui.activate.reconcile"), () => reconcileFlow(flowDeps, coordination))),
    vscode.commands.registerCommand("codemcp.pickWorkspace", pick),
    ...telemetry.commands,
    vscode.env.onDidChangeTelemetryEnabled(() => telemetry.sync("change")),
    registerLocalData(context, {
      binary,
      otherWindows: () => Math.max(0, coordination.view().windows.length - 1),
      gateway: (method, payload) => coordination.request(method, payload),
      stopGateway: () => rt.dispose(),
      endpointCredentials,
      secretKeys: [TELEGRAM_TOKEN_SECRET, OPENAI_KEY_SECRET, CF_TOKEN_SECRET],
    }),
    vscode.commands.registerCommand("codemcp.extension.open", () => vscode.commands.executeCommand("extension.open", context.extension.id)),
    vscode.commands.registerCommand("codemcp.restartGateway", async () => {
      // Restarting is an explicit verb with its own confirmation: it is never reachable by selecting a status row. A window whose
      // gateway failed has nothing to interrupt: there it is only another try.
      const ok = rt.snapshot().link.state === "failed" || await confirmPick(t("ui.activate.restart_the_codemcp_gateway"), t("ui.activate.requests_that_are_running_are_interrupted"), t("common.restart_gateway"));
      if (ok) await run(t("ui.activate.restart_the_gateway"), async () => { await rt.restartGateway(); return {}; });
    }),
    approvals.current.onDidChange(refresh),
    tunnel.onDidChange(refresh),
    cloudflare.onDidChange(refresh),
    localHttp.onDidChange(refresh),
    mcpMode.onDidChange(refresh),
    whatsNew.onDidChange(refresh),
    ...registerWhatsNew({ whatsNew, version: manifest.version, repository: manifest.repository.url, dismissClient: (principal) => mcpMode.dismissClient(principal), log }),
    // The gateway owns the connection; poll its sanitized status so the UI reflects reconnects and rejections.
    ((): { dispose(): void } => {
      const h = setInterval(() => { if (rt.snapshot().link.state !== "attached") return; followTunnel(); if (tunnel.view().enabled || tunnel.view().state !== undefined) void tunnel.refresh().catch(() => undefined); void cloudflare.refresh(); void localHttp.refresh(); void mcpMode.refresh(); }, 2000);
      return { dispose: () => clearInterval(h) };
    })(),
    context.secrets.onDidChange((ev) => {
      if (ev.key.startsWith("codemcp.endpoint.")) void endpointCredentials.sync(false, ev.key).catch((err: unknown) => log(`model endpoint secrets sync failed: ${problem(err)}`));
      if (ev.key === TELEGRAM_TOKEN_SECRET) { void telegramCredential.sync().catch((err: unknown) => log(`telegram token sync failed: ${problem(err)}`)); panels.formsChanged(); }
      // Profiles share the secret storage but not the settings: the window that stored or deleted a secret has applied it already.
      if (ev.key === OPENAI_KEY_SECRET) { void openaiFollower.sync("attach"); panels.formsChanged(); }
      if (ev.key === CF_TOKEN_SECRET) { void cloudflareFollower.sync("attach"); panels.formsChanged(); }
    }),
    vscode.workspace.onDidChangeConfiguration((ev) => {
      if (ev.affectsConfiguration("codemcp.language")) applyLanguage();
      if (ev.affectsConfiguration("codemcp")) panels.formsChanged();
      if (ev.affectsConfiguration("codemcp.openai")) void openaiFollower.sync();
      if (ev.affectsConfiguration("codemcp.cloudflare")) void cloudflareFollower.sync();
      if (ev.affectsConfiguration("codemcp.localHttp")) syncLocalHttp("change");
      if (ev.affectsConfiguration("codemcp.mcp.mode")) void mcpMode.apply().catch((err: unknown) => log(`MCP tool mode sync failed: ${problem(err)}`));
      if (ev.affectsConfiguration("codemcp.browser")) syncBrowser("change");
      if (ev.affectsConfiguration("codemcp.approvals.notifyWhenUnfocused")) syncAttention("change");
      if (ev.affectsConfiguration("codemcp.telemetry")) telemetry.sync("change");
    }),
    vscode.window.onDidChangeWindowState(() => syncAttention()),
    rt.onDidChange(() => { syncBrowser(); syncLocalHttp(); syncMcpMode(); syncAttention(); telemetry.sync(); telemetry.observe(); }),
    rt.onDidChange(followTunnel),
    vscode.commands.registerCommand("codemcp.cloudflare.setNamedToken", async () => {
      // A blank masked box every time: the stored token is never read back into it.
      await setTokenFromDialog(
        () => askInput({ title: t("ui.activate.codemcp_cloudflare_named_tunnel_token"), prompt: t("ui.activate.the_run_token_of_your_named"), password: true, validate: (v) => (v.trim().length < 20 ? t("ui.activate.that_does_not_look_like_a") : undefined) }),
        (token) => run(t("ui.activate.store_the_tunnel_token"), async () => { await cloudflare.setNamedToken(token); return {}; }),
      );
    }),
    vscode.commands.registerCommand("codemcp.cloudflare.removeNamedToken", () => deleteTokenWithConfirm(
      () => confirmPick(t("ui.activate.delete_the_named_tunnel_token"), t("ui.activate.the_named_tunnel_stops_and_clients"), t("ui.activate.delete_token")),
      () => run(t("ui.activate.remove_the_tunnel_token"), async () => { await cloudflare.removeNamedToken(); return {}; }),
    )),
    vscode.commands.registerCommand("_codemcp.copyMcpUrl", (channel: unknown) => (isMcpChannel(channel)
      ? copyMcpUrl(channel, { refresh: (c) => (c === "local" ? localHttp.refresh() : cloudflare.refresh()), snapshot, authPolicy: () => coordination.request("auth.status", {}).then(parseAuthSnapshot, () => undefined), write: (text) => vscode.env.clipboard.writeText(text) })
      : { ok: false, reason: t("ui.control_center.that_item_is_no_longer_available") })),
    vscode.commands.registerCommand("codemcp.cloudflare.startQuick", async () => {
      const ok = await confirmPick(
        t("ui.activate.start_a_public_quick_tunnel"),
        t("ui.activate.a_quick_tunnel_publishes_codemcp_on"),
        t("ui.activate.start_quick_tunnel"),
      );
      if (!ok) return;
      await run(t("ui.activate.start_the_quick_tunnel"), async () => {
        await announceQuick(await cloudflare.startQuick());
        return {};
      });
    }),
    vscode.commands.registerCommand("codemcp.cloudflare.stopQuick", () => run(t("ui.activate.stop_the_quick_tunnel"), async () => { await cloudflare.stopQuick(); return {}; })),
    vscode.commands.registerCommand("codemcp.openai.setCredential", () => setupOpenAi({
      tunnelId: () => cfg().get<string>("openai.tunnelId", "").trim(),
      ask: (field, validate) => askInput(field === "tunnelId"
        ? { title: t("ui.activate.codemcp_openai_tunnel_id"), prompt: t("ui.activate.the_tunnel_id_from_your_openai"), validate }
        : { title: t("ui.activate.codemcp_openai_tunnel_api_key"), prompt: t("ui.activate.stored_in_the_editor_s_secret"), password: true, validate }),
      saveTunnelId: (id) => cfg().update("openai.tunnelId", id, vscode.ConfigurationTarget.Global),
      hasKey: async () => ((await context.secrets.get(OPENAI_KEY_SECRET)) ?? "").length > 0,
      saveKey: async (key, enable) => {
        await run(t("ui.activate.store_the_tunnel_key"), async () => {
          await tunnel.setCredential(key);
          if (enable) await cfg().update("openai.enabled", true, vscode.ConfigurationTarget.Global);
          return {};
        });
      },
    })),
    vscode.commands.registerCommand("codemcp.browser.test", () => run(t("ui.activate.test_the_browser"), async () => { await testBackend(browserSettings); return {}; })),
    vscode.commands.registerCommand("codemcp.openai.removeCredential", async () => {
      if (!(await confirmPick(t("ui.activate.delete_the_openai_tunnel_key"), t("ui.activate.the_openai_tunnel_stops_until"), t("ui.activate.delete_key")))) return;
      await run(t("ui.activate.remove_the_tunnel_key"), async () => { await tunnel.removeCredential(); return {}; });
    }),
    vscode.commands.registerCommand("codemcp.mcp.copyConnection", async () => {
      await run(t("ui.activate.copy_the_local_mcp_connection"), async () => {
        await localHttp.sync();
        await localHttp.copyConnection(
          () => confirmPick(t("ui.activate.copy_the_local_mcp_connection_2"), t("ui.activate.the_connection_settings_include_a_bearer"), t("ui.activate.copy_connection")),
          (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
        );
        return {};
      });
    }),
    vscode.commands.registerCommand("codemcp.localHttp.enable", () => run(t("ui.activate.turn_on_local_mcp_http"), async () => { await localHttp.setEnabled(true); return {}; })),
    vscode.commands.registerCommand("codemcp.localHttp.disable", () => run(t("ui.activate.turn_off_local_mcp_http"), async () => { await localHttp.setEnabled(false); return {}; })),
    ...Object.entries(tunnelCommands({
      openai: tunnel,
      cloudflare,
      update: (key, value) => cfg().update(key, value, vscode.ConfigurationTarget.Global),
      run: (what, fn) => run(what, async () => { await fn(); return {}; }),
    })).map(([id, fn]) => vscode.commands.registerCommand(id, fn)),
    vscode.commands.registerCommand("codemcp.openai.test", async () => {
      const v = await tunnel.test();
      const msg = v.blocker ? t("ui.activate.not_running", { blocker: v.blocker }) : v.state === "connected" ? t("ui.activate.connected_to_the_openai_tunnel") : v.state === "authFailed" ? t("ui.activate.credentials_rejected_http", { http: v.rejectedStatus ?? "?" }) : `${t("ui.activate.state_state", { state: v.state ?? t("common.unknown") })}${v.lastError ? ` (${v.lastError})` : ""}`;
      void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: msg }));
    }),
    // Test hooks: registered only for an extension under development or test (never ExtensionMode.Production). In a normal install these commands do not exist, so no other extension can drive activation or the workspace bridge through them.
    ...(context.extensionMode !== vscode.ExtensionMode.Production
      ? [
      vscode.commands.registerCommand("_codemcp.getStatus", () => snapshot()),
      vscode.commands.registerCommand("_codemcp.viewModel", (name: string) => panels.model(name)),
      vscode.commands.registerCommand("_codemcp.presentationStats", () => panels.stats()),
      vscode.commands.registerCommand("_codemcp.controlCenterMessage", (raw: unknown) => panels.message(raw)),
      vscode.commands.registerCommand("_codemcp.formResolve", (id: string) => forms.resolve(id)),
      vscode.commands.registerCommand("_codemcp.restartGateway", () => rt.restartGateway()),
      vscode.commands.registerCommand("_codemcp.testApprovalDecision", (d?: "allowOnce" | "deny") => { testDecision = d; }),
      vscode.commands.registerCommand("_codemcp.openaiSetKey", (k: string) => tunnel.setCredential(k)),
      vscode.commands.registerCommand("_codemcp.openaiRemoveKey", () => tunnel.removeCredential()),
      vscode.commands.registerCommand("_codemcp.openaiSync", () => tunnel.sync("force")),
      vscode.commands.registerCommand("_codemcp.cloudflareQuick", () => cloudflare.startQuick()),
      vscode.commands.registerCommand("_codemcp.bridgeCall", (method: string, payload?: Record<string, unknown>) => bridge.call(method, payload ?? {})),
      vscode.commands.registerCommand("_codemcp.activate", () => coordination.activate()),
      vscode.commands.registerCommand("_codemcp.deactivate", () => coordination.deactivate()),
      vscode.commands.registerCommand("_codemcp.reconcile", (acknowledged?: boolean) => coordination.reconcile(acknowledged === true)),
      vscode.commands.registerCommand("_codemcp.workspaceInfo", () => coordination.workspaceInfo()),
      vscode.commands.registerCommand("_codemcp.gatewayRequest", (method: string, payload?: Record<string, unknown>) => coordination.request(method, payload ?? {})),
      ]
      : []),
    { dispose: () => void rt.dispose() },
  );
  // Never block activation on the (bounded) companion wait and the gateway election.
  void waitSetting.migrate().then(() => rt.start()).then(refresh).then(() => {
    syncLocalHttp();
    syncMcpMode();
    // Attaching already pushed the tunnels; without a gateway the sync makes the views say so.
    if (attachment() === undefined) { void openaiFollower.sync("attach"); void cloudflareFollower.sync("attach"); }
  });
}

export async function deactivateUi(): Promise<void> {
  await runtime?.dispose();
  runtime = undefined;
}
