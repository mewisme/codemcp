import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { askInput, choosePick, confirmPick } from "./flow-vscode.js";
import type { Push } from "./own-settings.js";
import type { Snapshot } from "./status.js";
import {
  REPORT_DESCRIPTION_BYTES, backgroundEvent, bootstrapEvent, clipUtf8, configurePayload, consentGate, installEvent, parseBuiltReport, reportFileName, reviewText, telemetryRequest,
  type BuiltReport, type WindowEvent,
} from "./telemetry.js";

const ID_KEY = "codemcp.telemetry.id";
const ASKED_KEY = "codemcp.telemetry.asked";
const VERSION_KEY = "codemcp.telemetry.version";
const QUEUE_MAX = 20;

export interface TelemetryDeps {
  context: vscode.ExtensionContext;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  snapshot(): Snapshot;
  log(line: string): void;
}

export interface TelemetryHandle {
  /** Tells the gateway the owner's choice; call after a window or a link change, and with "change" after a setting changed. */
  sync(push?: Push): void;
  /** Looks at the snapshot for events only this window can know about. */
  observe(): void;
  /** Counts an event only this window knows about (it is queued until the gateway has the owner's choice). */
  note(e: WindowEvent): void;
}

const problem = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : "error");

/**
 * Product telemetry and the support report, window side. The owner's choice (`codemcp.telemetry.enabled`, off by
 * default) and VS Code's own telemetry switch both have to allow it; the gateway holds the policy and the sender.
 */
export function registerTelemetry(deps: TelemetryDeps): TelemetryHandle & { commands: vscode.Disposable[] } {
  const { context } = deps;
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration("codemcp");
  const editorAllows = (): boolean => vscode.env.isTelemetryEnabled !== false;
  const allowed = (): boolean => config().get<boolean>("telemetry.enabled", false) === true && editorAllows();
  const anonymousId = (): string => {
    let id = context.globalState.get<string>(ID_KEY);
    if (!id) {
      id = randomUUID();
      void context.globalState.update(ID_KEY, id);
    }
    return id;
  };

  let syncedFor = "";
  let eventsAvailable = false;
  let queue: WindowEvent[] = [];
  const send = (e: WindowEvent): void => {
    if (deps.snapshot().link.state !== "attached" || !configured) {
      if (queue.length < QUEUE_MAX) queue.push(e);
      return;
    }
    // The gateway may record for another editor whose owner agreed; what this window sees needs the agreement given here.
    if (!allowed()) return;
    void deps.request("telemetry.record", { ...e }).catch((err: unknown) => deps.log(`telemetry event was not recorded: ${problem(err)}`));
  };
  let configured = false;

  const questionPending = (): boolean => {
    if (context.extensionMode !== vscode.ExtensionMode.Production) return false;
    if (context.globalState.get<boolean>(ASKED_KEY) === true || !eventsAvailable || !editorAllows()) return false;
    const inspected = config().inspect<boolean>("telemetry.enabled");
    return inspected?.globalValue === undefined && inspected?.workspaceValue === undefined && inspected?.workspaceFolderValue === undefined;
  };

  const release = (): void => {
    // The link may have dropped while the question was open: everything waits for the gateway's next answer.
    if (deps.snapshot().link.state !== "attached") return;
    configured = true;
    const pending = queue;
    queue = [];
    for (const e of pending) send(e);
    const last = context.globalState.get<string>(VERSION_KEY);
    const install = installEvent(last, deps.snapshot().componentVersion, process.platform, process.arch);
    if (install) {
      void context.globalState.update(VERSION_KEY, deps.snapshot().componentVersion);
      send(install);
    }
  };

  const afterConfigure = consentGate({
    pending: questionPending,
    ask: async () => {
      await context.globalState.update(ASKED_KEY, true);
      return confirmPick(t("ui.telemetry.ask_title"), t("ui.telemetry.ask_detail"), t("ui.telemetry.ask_enable"));
    },
    enable: () => config().update("telemetry.enabled", true, vscode.ConfigurationTarget.Global),
    release,
  });

  /** The owner chose in this editor, possibly earlier in this window and reset since. */
  let chosen = false;
  const sync = (push: Push = "attach"): void => {
    const link = deps.snapshot().link;
    if (link.state !== "attached") {
      syncedFor = "";
      configured = false;
      return;
    }
    const enabled = allowed();
    chosen ||= config().inspect<boolean>("telemetry.enabled")?.globalValue !== undefined;
    const input = { enabled, anonymousId: enabled ? anonymousId() : "", version: vscode.version, remoteName: vscode.env.remoteName, osRelease: os.release(), chosen, editorAllows: editorAllows() };
    const { method, payload } = telemetryRequest(input, push);
    const key = `${link.pid}:${method}:${JSON.stringify(configurePayload(input))}`;
    if (key === syncedFor) return;
    syncedFor = key;
    void deps.request(method, payload).then((r) => {
      eventsAvailable = r["eventsAvailable"] === true;
      void afterConfigure().catch((err: unknown) => deps.log(`telemetry question failed: ${problem(err)}`));
    }).catch((err: unknown) => {
      syncedFor = "";
      deps.log(`telemetry settings were not applied: ${problem(err)}`);
    });
  };

  let bootstrapped = false;
  let before = { link: deps.snapshot().link.state, companion: deps.snapshot().companion.state };
  const observe = (): void => {
    const s = deps.snapshot();
    const now = { link: s.link.state, companion: s.companion.state };
    if (!bootstrapped) {
      const e = bootstrapEvent(s.companion);
      if (e) {
        bootstrapped = true;
        send(e);
      }
    }
    const bg = backgroundEvent(before, now);
    before = now;
    if (bg) send(bg);
  };

  const saveReport = async (report: BuiltReport): Promise<void> => {
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(reportFileName(report.bundleId)), filters: { Zip: ["zip"] } });
    if (!target) return;
    await vscode.workspace.fs.writeFile(target, Buffer.from(report.zipBase64, "base64"));
    void vscode.window.showInformationMessage(t("ui.telemetry.report_saved", { name: target.fsPath }));
  };

  const sendReport = async (): Promise<void> => {
    if (deps.snapshot().link.state !== "attached") {
      void vscode.window.showErrorMessage(t("ui.telemetry.report_not_attached"));
      return;
    }
    const description = await askInput({ title: t("ui.telemetry.report_title"), prompt: t("ui.telemetry.report_prompt"), multiline: true });
    if (description === undefined) return;
    let report: BuiltReport | undefined;
    try {
      report = parseBuiltReport(await deps.request("telemetry.report.build", { description: clipUtf8(description, REPORT_DESCRIPTION_BYTES) }));
    } catch (err) {
      void vscode.window.showErrorMessage(t("ui.telemetry.report_failed", { reason: problem(err) }));
      return;
    }
    if (!report) return;
    const doc = await vscode.workspace.openTextDocument({ content: reviewText(report), language: "plaintext" });
    await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
    const send = t("ui.telemetry.report_send");
    const save = t("ui.telemetry.report_save");
    const detail = t("ui.telemetry.report_review_detail", { size: Math.max(1, Math.round(report.sizeBytes / 1024)) });
    const choice = await choosePick(t("ui.telemetry.report_review_message"), detail, report.reportsAvailable ? [send, save] : [save]);
    if (choice === save) await saveReport(report);
    if (choice !== send) return;
    try {
      await deps.request("telemetry.report.send", { bundleId: report.bundleId });
      void vscode.window.showInformationMessage(t("ui.telemetry.report_sent", { id: report.bundleId.slice(0, 8) }));
    } catch (err) {
      void vscode.window.showErrorMessage(t("ui.telemetry.report_failed", { reason: problem(err) }));
    }
  };

  return {
    sync,
    observe,
    note: send,
    commands: [vscode.commands.registerCommand("codemcp.telemetry.sendReport", () => sendReport().catch((err: unknown) => void vscode.window.showErrorMessage(t("ui.telemetry.report_failed", { reason: problem(err) }))))],
  };
}
