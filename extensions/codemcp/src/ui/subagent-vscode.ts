// The editor side of the subagent commands (rules in subagent-flow.ts). None of them starts a run.
import * as vscode from "vscode";
import { t } from "../i18n.js";
import { addPathDeny, cancelRun, disableSubagent, enableSubagent, removePathDeny, setBudget, setMaxRunning, setScopeCeiling, type SubagentFlowDeps } from "./subagent-flow.js";

/** Registers every `codemcp.subagent.*` command. `guard` reports a failure of a command as an error notification. */
export function registerSubagentCommands(d: SubagentFlowDeps, open: () => void, guard: (what: string, fn: () => Promise<void>) => () => Promise<void>): vscode.Disposable[] {
  const reg = (id: string, run: (arg: unknown) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(`codemcp.subagent.${id}`, (arg?: unknown) => guard(id === "cancel" ? t("ui.subagent_vscode.cancel_the_run") : t("ui.subagent_vscode.change_the_subagent_settings"), () => run(arg))());
  return [
    vscode.commands.registerCommand("codemcp.subagent.show", open),
    reg("cancel", (a) => cancelRun(d, typeof a === "string" ? a : undefined)),
    reg("enable", () => enableSubagent(d)),
    reg("disable", () => disableSubagent(d)),
    reg("setScopeCeiling", () => setScopeCeiling(d)),
    reg("setBudget", () => setBudget(d)),
    reg("setMaxRunning", () => setMaxRunning(d)),
    reg("addPathDeny", () => addPathDeny(d)),
    reg("removePathDeny", () => removePathDeny(d)),
  ];
}
