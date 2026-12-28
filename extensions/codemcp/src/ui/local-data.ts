// Deleting everything CodeMCP keeps on this host: the state directory of the gateway and the private storage of the extension.
// Uninstalling removes neither. Free of `vscode`, so the rules can be tested: nothing is stopped or deleted before an explicit yes, and
// nothing is deleted while another window uses the data.
import { readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { t } from "../i18n.js";
import { readEndpoint } from "./endpoint.js";

/** How long a gateway of another window gets to show itself after ours ended: longer than the pauses between its attempts. */
const TAKEOVER_MS = 5000;

export interface LocalDataDeps {
  /** The state directory was moved with CODEMCP_STATE_DIR: it may hold files that are not ours. */
  customStateDir: boolean;
  stateDir(): Promise<string>;
  /** The private storage of the extension. */
  storageDir: string;
  /** How many other windows are connected to the gateway, as far as this window knows. */
  otherWindows(): number;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** Ends everything this window runs, its gateway included. CodeMCP does not work in it until it is reloaded. */
  stop(): Promise<void>;
  /** Removes the saved keys and tokens and the notes in the editor's own state; resolves with what it could not remove. */
  forgetSecrets(): Promise<string[]>;
  /** Shows the outcome and offers to uninstall or to reload the window. */
  finished(message: string): void;
  refused(message: string): void;
  isAlive?(pid: number): boolean;
  takeoverMs?: number;
}

export type LocalDataOutcome = "refused" | "cancelled" | "deleted" | "partly";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether a gateway runs on `dir`, or starts there within `ms`. */
async function gatewayAppears(dir: string, ms: number, isAlive: (pid: number) => boolean): Promise<boolean> {
  for (const end = Date.now() + ms; ;) {
    const pid = readEndpoint(dir)?.pid;
    if (pid !== undefined && isAlive(pid)) return true;
    if (Date.now() >= end) return false;
    await sleep(100);
  }
}

/** Deletes a directory entry by entry, so that one file in use does not keep the rest. Resolves with what is left. */
export async function deleteTree(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : [dir];
  }
  const left: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => left.push(path));
  }
  if (left.length === 0) await rmdir(dir).catch(() => left.push(dir));
  return left;
}

export async function deleteLocalData(d: LocalDataDeps): Promise<LocalDataOutcome> {
  const state = await d.stateDir();
  const dirs = [state, d.storageDir];
  if (d.customStateDir) {
    d.refused(t("ui.local_data.custom_state_dir", { dirs: dirs.join("\n") }));
    return "refused";
  }
  if (d.otherWindows() > 0) {
    d.refused(t("ui.local_data.close_the_other_windows"));
    return "refused";
  }
  if (!(await d.confirm(t("ui.local_data.delete_all_local_data"), t("ui.local_data.what_is_deleted", { dirs: dirs.join("\n") }), t("ui.local_data.delete")))) return "cancelled";
  // The dialog can stay open for a long time: a window that connected meanwhile still uses the data and the gateway.
  if (d.otherWindows() > 0) {
    d.refused(t("ui.local_data.close_the_other_windows"));
    return "refused";
  }
  await d.stop();
  // A window this one did not know of starts a gateway of its own as soon as ours is gone.
  if (await gatewayAppears(state, d.takeoverMs ?? TAKEOVER_MS, d.isAlive ?? alive)) {
    d.finished(t("ui.local_data.another_window_took_over"));
    return "refused";
  }
  const left = [...(await deleteTree(state)), ...(await deleteTree(d.storageDir))];
  left.push(...(await d.forgetSecrets()));
  d.finished(left.length === 0 ? t("ui.local_data.deleted") : t("ui.local_data.deleted_except", { left: left.join("\n") }));
  return left.length === 0 ? "deleted" : "partly";
}
