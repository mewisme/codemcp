import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic, type FolderUri } from "@codemcp/protocol";
import { BridgeClient } from "./bridge.js";
import { IDENTITY } from "./build.js";
import { Coordination } from "./coordination.js";
import { resolveStateDir } from "./endpoint.js";
import { Runtime } from "./runtime.js";
import { computeOverall, type Snapshot } from "./status.js";
import { GatewaySupervisor } from "./supervisor.js";
import { OpenAiTunnel, validateKey, validateTunnelId } from "./tunnel.js";
import { StatusBar, StatusView } from "./view.js";

let runtime: Runtime | undefined;

/** SecretStorage key of the OpenAI tunnel API key. */
const OPENAI_KEY_SECRET = "codemcp.openai.tunnelKey";

function folders(): FolderUri[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => ({ scheme: f.uri.scheme, authority: f.uri.authority, path: f.uri.path }));
}

/** `local`, or the remote authority (`wsl+Debian`, `ssh-remote+host`): part of the workspace identity. */
function environmentId(): string {
  const first = vscode.workspace.workspaceFolders?.[0]?.uri;
  return first && first.scheme !== "file" && first.authority ? first.authority : "local";
}

function problem(e: unknown): string {
  return sanitizeDiagnostic(e instanceof ProtocolError || e instanceof Error ? e.message : "request failed");
}

/** UI companion. Runs on the local machine: attaches to (or starts) the machine's gateway and coordinates activation. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const channel = vscode.window.createOutputChannel("CodeMCP", { log: true });
  const log = (line: string): void => channel.info(sanitizeDiagnostic(line));
  const windowInstanceId = randomUUID();

  const bridge = new BridgeClient(
    {
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      getCommands: () => vscode.commands.getCommands(true),
      now: () => Date.now(),
      newId: () => randomUUID(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    IDENTITY,
    windowInstanceId,
  );
  const binary = join(context.extensionUri.fsPath, "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
  const supervisor = new GatewaySupervisor({
    stateDir: () => resolveStateDir(binary),
    gatewayBinary: binary,
    identity: IDENTITY,
    windowInstanceId,
    editor: vscode.env.appName,
    log,
  });
  const coordination = new Coordination({
    windowInstanceId,
    editor: vscode.env.appName,
    environment: environmentId,
    label: () => vscode.workspace.name ?? "(no folder)",
    folders,
    bridgeCall: (method, payload, timeoutMs) => bridge.call(method, payload, timeoutMs),
    log,
  });
  const rt = new Runtime({
    bridge,
    supervisor,
    coordination,
    identity: IDENTITY,
    companionTimeoutMs: () => vscode.workspace.getConfiguration("codemcp").get<number>("bridge.companionTimeoutMs", 15_000),
    healthIntervalMs: 30_000,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    log,
  });
  runtime = rt;

  const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration("codemcp");
  const tunnel = new OpenAiTunnel({
    secrets: {
      get: async () => context.secrets.get(OPENAI_KEY_SECRET),
      store: async (v) => context.secrets.store(OPENAI_KEY_SECRET, v),
      delete: async () => context.secrets.delete(OPENAI_KEY_SECRET),
    },
    settings: { tunnelId: () => cfg().get<string>("openai.tunnelId", ""), enabled: () => cfg().get<boolean>("openai.enabled", false) },
    request: (method, payload) => coordination.request(method, payload),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  });
  const snapshot = (): Snapshot => ({ ...rt.snapshot(), openai: tunnel.view() });
  const syncTunnel = (): void => void tunnel.sync().catch((err: unknown) => log(`tunnel sync failed: ${problem(err)}`));

  const view = new StatusView(snapshot);
  const bar = new StatusBar();
  const refresh = (): void => {
    view.refresh();
    bar.update(snapshot());
    void vscode.commands.executeCommand("setContext", "codemcp.holdsLease", coordination.view().role === "holder");
    void vscode.commands.executeCommand("setContext", "codemcp.blocked", coordination.view().state === "blocked");
  };
  refresh();

  const run = async (what: string, fn: () => Promise<Record<string, unknown>>): Promise<void> => {
    try {
      const r = await fn();
      if (r["result"] === "waiting") {
        void vscode.window.showInformationMessage("CodeMCP: waiting for the active window to finish running operations before switching.");
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`CodeMCP: could not ${what}: ${problem(e)}`);
    }
  };

  const pick = async (): Promise<void> => {
    const v = coordination.view();
    const items: (vscode.QuickPickItem & { action?: "here" | "none" | "reconcile" | "info" })[] = [
      { label: `${v.role === "holder" ? "$(record)" : "$(circle-large-outline)"} This window`, description: vscode.workspace.name ?? "(no folder)", detail: v.role === "holder" ? "Active: MCP tools run in this workspace" : "Activate here", action: "here" },
      { label: `${v.state === "none" ? "$(record)" : "$(circle-large-outline)"} None`, detail: "No workspace is active; MCP tools are rejected", action: "none" },
    ];
    for (const w of v.windows.filter((x) => x.windowId !== v.youId)) {
      items.push({ label: `${w.isHolder ? "$(record)" : "$(circle-large-outline)"} ${w.label}`, description: `${w.environment} · ${w.editor}`, detail: "Another window: switch to it to activate it, or activate here to take over", action: "info" });
    }
    if (v.state === "blocked") items.unshift({ label: "$(debug-restart) Reconcile blocked workspace", detail: "Confirm that the interrupted operation is no longer running", action: "reconcile" });
    const chosen = await vscode.window.showQuickPick(items, { title: "CodeMCP: active workspace", placeHolder: "Choose where MCP tools may run (one at a time)" });
    if (!chosen) return;
    if (chosen.action === "here") await run("activate this window", () => coordination.activate());
    else if (chosen.action === "none") {
      if (v.role === "holder") await run("deactivate", () => coordination.deactivate());
      else void vscode.window.showInformationMessage("CodeMCP: only the active window can deactivate itself.");
    } else if (chosen.action === "reconcile") {
      const ok = await vscode.window.showWarningMessage("Reconcile only after confirming no interrupted command is still running. CodeMCP cannot verify this for you.", { modal: true }, "Reconcile");
      if (ok === "Reconcile") await run("reconcile", () => coordination.reconcile());
    }
  };

  context.subscriptions.push(
    channel,
    view,
    bar,
    rt.onDidChange(refresh),
    vscode.window.registerTreeDataProvider("codemcp.status", view),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void coordination.update().catch((e: unknown) => log(`workspace update failed: ${problem(e)}`))),
    vscode.commands.registerCommand("codemcp.showStatus", async () => {
      const o = computeOverall(snapshot());
      await vscode.window.showInformationMessage(`CodeMCP: ${o.label}. ${o.detail}`);
    }),
    vscode.commands.registerCommand("codemcp.activateHere", () => run("activate this window", () => coordination.activate())),
    vscode.commands.registerCommand("codemcp.deactivate", () => run("deactivate", () => coordination.deactivate())),
    vscode.commands.registerCommand("codemcp.reconcile", pick),
    vscode.commands.registerCommand("codemcp.pickWorkspace", pick),
    vscode.commands.registerCommand("codemcp.restartGateway", () => rt.restartGateway()),
    tunnel.onDidChange(refresh),
    // The gateway owns the connection; poll its sanitized status so the UI reflects reconnects and rejections.
    ((): { dispose(): void } => {
      const h = setInterval(() => { if (tunnel.view().enabled && rt.snapshot().link.state === "attached") void tunnel.refresh().catch(() => undefined); }, 2000);
      return { dispose: () => clearInterval(h) };
    })(),
    context.secrets.onDidChange((ev) => { if (ev.key === OPENAI_KEY_SECRET) syncTunnel(); }),
    vscode.workspace.onDidChangeConfiguration((ev) => { if (ev.affectsConfiguration("codemcp.openai")) syncTunnel(); }),
    rt.onDidChange(() => { if (rt.snapshot().link.state === "attached" && tunnel.view().blocker === "not attached to the gateway") syncTunnel(); }),
    vscode.commands.registerCommand("codemcp.openai.setCredential", async () => {
      let id = cfg().get<string>("openai.tunnelId", "").trim();
      if (validateTunnelId(id)) {
        const entered = await vscode.window.showInputBox({ title: "CodeMCP: OpenAI tunnel ID", prompt: "The tunnel ID from your OpenAI Secure MCP Tunnel setup", validateInput: (v) => validateTunnelId(v.trim()) });
        if (!entered) return;
        id = entered.trim();
        await cfg().update("openai.tunnelId", id, vscode.ConfigurationTarget.Global);
      }
      const key = await vscode.window.showInputBox({ title: "CodeMCP: OpenAI tunnel API key", prompt: "Stored in the editor's secret storage. It is never written to settings, files or logs.", password: true, ignoreFocusOut: true, validateInput: (v) => validateKey(v.trim()) });
      if (!key) return;
      await cfg().update("openai.enabled", true, vscode.ConfigurationTarget.Global);
      await run("store the tunnel key", async () => { await tunnel.setCredential(key); return {}; });
    }),
    vscode.commands.registerCommand("codemcp.openai.removeCredential", () => run("remove the tunnel key", async () => { await tunnel.removeCredential(); return {}; })),
    vscode.commands.registerCommand("codemcp.openai.enable", async () => { await cfg().update("openai.enabled", true, vscode.ConfigurationTarget.Global); }),
    vscode.commands.registerCommand("codemcp.openai.disable", async () => { await cfg().update("openai.enabled", false, vscode.ConfigurationTarget.Global); }),
    vscode.commands.registerCommand("codemcp.openai.test", async () => {
      const v = await tunnel.test();
      const msg = v.blocker ? `not running: ${v.blocker}` : v.state === "connected" ? "connected to the OpenAI tunnel" : v.state === "authFailed" ? `credentials rejected (HTTP ${v.rejectedStatus ?? "?"})` : `state: ${v.state ?? "unknown"}${v.lastError ? ` (${v.lastError})` : ""}`;
      void vscode.window.showInformationMessage(`CodeMCP: ${msg}`);
    }),
    // Hidden (underscore) commands used by tests and, later, by the product UI.
    vscode.commands.registerCommand("_codemcp.getStatus", () => snapshot()),
    vscode.commands.registerCommand("_codemcp.openaiSetKey", (k: string) => tunnel.setCredential(k)),
    vscode.commands.registerCommand("_codemcp.openaiSync", () => tunnel.sync(true)),
    vscode.commands.registerCommand("_codemcp.bridgeCall", (method: string, payload?: Record<string, unknown>) => bridge.call(method, payload ?? {})),
    vscode.commands.registerCommand("_codemcp.activate", () => coordination.activate()),
    vscode.commands.registerCommand("_codemcp.deactivate", () => coordination.deactivate()),
    vscode.commands.registerCommand("_codemcp.reconcile", () => coordination.reconcile()),
    vscode.commands.registerCommand("_codemcp.workspaceInfo", () => coordination.workspaceInfo()),
    { dispose: () => void rt.dispose() },
  );
  // Never block activation on the (bounded) companion wait and the gateway election.
  void rt.start().then(refresh).then(() => syncTunnel());
}

export async function deactivate(): Promise<void> {
  await runtime?.dispose();
  runtime = undefined;
}
