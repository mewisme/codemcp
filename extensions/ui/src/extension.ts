import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { BridgeClient } from "./bridge.js";
import { IDENTITY } from "./build.js";
import { GatewayProcess } from "./gateway.js";
import { Runtime } from "./runtime.js";
import { computeOverall } from "./status.js";
import { StatusBar, StatusView } from "./view.js";

let runtime: Runtime | undefined;

/** UI companion. Runs on the local machine, owns the gateway child and talks to the workspace companion. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const channel = vscode.window.createOutputChannel("CodeMCP", { log: true });
  const log = (line: string): void => channel.info(sanitizeDiagnostic(line));

  const bridge = new BridgeClient(
    {
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      getCommands: () => vscode.commands.getCommands(true),
      now: () => Date.now(),
      newId: () => randomUUID(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    IDENTITY,
    randomUUID(),
  );
  const binary = join(context.extensionUri.fsPath, "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
  const gateway = new GatewayProcess(binary, log);
  const rt = new Runtime({
    bridge,
    gateway,
    identity: IDENTITY,
    companionTimeoutMs: () => vscode.workspace.getConfiguration("codemcp").get<number>("bridge.companionTimeoutMs", 15_000),
    healthIntervalMs: 30_000,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    log,
  });
  runtime = rt;

  const view = new StatusView(() => rt.snapshot());
  const bar = new StatusBar();
  const refresh = (): void => {
    view.refresh();
    bar.update(rt.snapshot());
  };
  refresh();
  context.subscriptions.push(
    channel,
    view,
    bar,
    rt.onDidChange(refresh),
    vscode.window.registerTreeDataProvider("codemcp.status", view),
    vscode.commands.registerCommand("codemcp.showStatus", async () => {
      const o = computeOverall(rt.snapshot());
      await vscode.window.showInformationMessage(`CodeMCP: ${o.label}. ${o.detail}`);
    }),
    vscode.commands.registerCommand("codemcp.restartGateway", () => rt.restartGateway()),
    // Hidden (underscore) command used by tests and, later, by the product UI.
    vscode.commands.registerCommand("_codemcp.getStatus", () => rt.snapshot()),
    vscode.commands.registerCommand("_codemcp.bridgeCall", (method: string, payload?: Record<string, unknown>) => bridge.call(method, payload ?? {})),
    vscode.commands.registerCommand("_codemcp.gatewayCall", (method: string, payload?: Record<string, unknown>) => gateway.request(method, payload ?? {})),
    { dispose: () => void rt.dispose() },
  );
  // Never block activation on the (bounded) companion wait.
  void rt.start().then(refresh);
}

export async function deactivate(): Promise<void> {
  await runtime?.dispose();
  runtime = undefined;
}
