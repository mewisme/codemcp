// The editor side of the Browser hub commands (rules in browser-hub-flow.ts): the same dialogs as the agent backends commands (the
// Control Center page's own when the page asked, the editor's otherwise) and one command per button of the Browser page. A command
// takes at most one target, checked here against its shape and by the flow against live facts.
import * as vscode from "vscode";
import { t } from "../i18n.js";
import { closeSession, closeTab, createProfile, deleteProfile, grantProfile, openSessionViewer, restartSession, revokeProfile, setPrivateMode, setProfileMode, useCamoufox, type BrowserHubDeps } from "./browser-hub-flow.js";
import { vscodeBackendsFlowUi } from "./backends-vscode.js";

export const vscodeBrowserHubUi = vscodeBackendsFlowUi;

const word = (arg: unknown): string | undefined => (typeof arg === "string" ? arg : undefined);

/** Registers every `codemcp.browser.*` command of the hub. `guard` reports a failure of a command as an error notification. */
export function registerBrowserHubCommands(d: BrowserHubDeps, guard: (what: string, fn: () => Promise<void>) => () => Promise<void>): vscode.Disposable[] {
  const reg = (id: string, what: string, run: (arg: unknown) => Promise<void>): vscode.Disposable => vscode.commands.registerCommand(`codemcp.browser.${id}`, (arg?: unknown) => guard(what, () => run(arg))());
  return [
    reg("profile.create", t("ui.browser_hub_vscode.create_the_browser_profile"), () => createProfile(d)),
    reg("profile.delete", t("ui.browser_hub_vscode.delete_the_browser_profile"), (a) => deleteProfile(d, word(a))),
    reg("profile.setMode", t("ui.browser_hub_vscode.change_the_mode_of_the_browser_profile"), (a) => setProfileMode(d, word(a))),
    reg("profile.grant", t("ui.browser_hub_vscode.give_access_to_the_browser_profile"), (a) => grantProfile(d, word(a))),
    reg("profile.revoke", t("ui.browser_hub_vscode.take_access_to_the_browser_profile_away"), (a) => revokeProfile(d, word(a))),
    reg("session.close", t("ui.browser_hub_vscode.close_the_browser_session"), (a) => closeSession(d, word(a))),
    reg("session.closeTab", t("ui.browser_hub_vscode.close_the_browser_tab"), (a) => closeTab(d, word(a))),
    reg("session.restart", t("ui.browser_hub_vscode.restart_the_browser_session"), (a) => restartSession(d, word(a))),
    reg("viewer.open", t("ui.browser_hub_vscode.watch_the_browser_session"), (a) => openSessionViewer(d, word(a))),
    reg("useCamoufox", t("ui.browser_hub_vscode.use_camoufox_for_the_browser_tools"), () => useCamoufox(d)),
    reg("setPrivateMode", t("ui.browser_hub_vscode.set_the_mode_of_private_sessions"), () => setPrivateMode(d)),
  ];
}
