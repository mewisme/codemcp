// `CodeMCP: Delete Local Data`: what local-data.ts needs from the editor. It is never run by anything but the person.
import * as vscode from "vscode";
import { t } from "../i18n.js";
import { deactivateWorkspace } from "../workspace/activate.js";
import { keyOf, type CredentialName } from "./capability-credentials.js";
import { resolveStateDir } from "./endpoint.js";
import type { EndpointCredentials } from "./endpoint-credentials.js";
import { confirmPick } from "./flow-vscode.js";
import { deleteLocalData } from "./local-data.js";
import { parseEndpoints, type Endpoint } from "./model-api.js";

export interface LocalDataCommandDeps {
  binary: string;
  otherWindows(): number;
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Ends this window's gateway connection and the gateway it started. */
  stopGateway(): Promise<void>;
  endpointCredentials: Pick<EndpointCredentials, "dropEndpoint">;
  /** The secret storage keys of the tunnels and Telegram. */
  secretKeys: readonly string[];
}

export function registerLocalData(context: vscode.ExtensionContext, d: LocalDataCommandDeps): vscode.Disposable {
  // Only the gateway knows the model endpoints, so they are asked for before it ends.
  let endpoints: Endpoint[] | undefined;
  const forgetSecrets = async (): Promise<string[]> => {
    const names = context.globalState.get<CredentialName[]>("codemcp.capability.credentialNames", []);
    for (const key of [...d.secretKeys, ...names.map(keyOf)]) await context.secrets.delete(key);
    let kept = endpoints === undefined ? 1 : 0;
    for (const e of endpoints ?? []) kept += await d.endpointCredentials.dropEndpoint(e);
    for (const key of context.globalState.keys()) if (key.startsWith("codemcp.")) await context.globalState.update(key, undefined);
    return kept === 0 ? [] : [t("ui.local_data.model_endpoint_keys")];
  };
  const finished = (message: string): void => {
    const uninstall = t("ui.local_data.uninstall");
    const reload = t("ui.local_data.reload_window");
    void vscode.window.showInformationMessage(message, uninstall, reload).then(async (chosen) => {
      if (chosen === uninstall) await vscode.commands.executeCommand("workbench.extensions.uninstallExtension", context.extension.id);
      if (chosen !== undefined) await vscode.commands.executeCommand("workbench.action.reloadWindow");
    });
  };
  return vscode.commands.registerCommand("codemcp.deleteLocalData", async () => {
    try {
      await deleteLocalData({
        customStateDir: (process.env["CODEMCP_STATE_DIR"] ?? "") !== "",
        stateDir: () => resolveStateDir(d.binary),
        storageDir: context.globalStorageUri.fsPath,
        otherWindows: d.otherWindows,
        confirm: confirmPick,
        stop: async () => {
          endpoints = await d.gateway("model.endpoint.list", {}).then((r) => parseEndpoints(r)?.endpoints, () => undefined);
          await deactivateWorkspace();
          await d.stopGateway();
        },
        forgetSecrets,
        finished,
        refused: (message) => { void vscode.window.showWarningMessage(message); },
      });
    } catch (e) {
      void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what: t("ui.local_data.delete_local_data"), detail: e instanceof Error ? e.message : t("common.request_failed") }));
    }
  });
}
