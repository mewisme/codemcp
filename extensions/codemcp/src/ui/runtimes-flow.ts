// What happens when the person uses a button on the Runtimes & Assets page (or the matching command): the page's own facts
// are checked first, anything that discards something asks through a native Quick Pick, and only then does the workspace host
// get the request, which checks everything again against its live state. Free of `vscode` so the rules can be tested.
import { t } from "../i18n.js";
import type { AssetAction } from "../workspace/runtimes-asset.js";
import type { RuntimeAction, RuntimeActResult, RefusalReason, RuntimesFacts } from "../workspace/runtimes-facts.js";

/** The programs this half of the extension downloads itself (Camoufox): their facts come from here and their buttons are answered here, not by the workspace host. */
export interface LocalAssets {
  owns(target: string): boolean;
  act(action: AssetAction, target: string): Promise<RuntimeActResult>;
}

export interface RuntimesFlowDeps {
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Downloaded programs owned by this half; any action on one of them never reaches `host`. */
  local?: LocalAssets;
  ui: {
    confirm(message: string, detail: string, button: string): Promise<boolean>;
    info(message: string): void;
    warn(message: string): void;
  };
  /** The facts of the page as last fetched; `refresh` fetches them again. */
  facts(): RuntimesFacts | undefined;
  refresh(): Promise<void>;
}

export type RuntimeActionOutcome = "done" | "refused" | "cancelled";

/** The reasons an action on a downloaded program can be unavailable, in words (also used by the page next to a disabled button). */
export function refusalWords(r: RefusalReason): string {
  switch (r) {
    case "turnedOff": return t("ui.runtimes_flow.bun_is_turned_off_in_settings");
    case "installedChannel": return t("ui.runtimes_flow.the_installed_only_channel_never_downloads");
    case "unsupported": return t("ui.runtimes_flow.there_is_no_build_of_it");
    case "busy": return t("ui.runtimes_flow.an_install_is_already_running_wait");
    case "alreadyReady": return t("ui.runtimes_flow.nothing_failed_it_is_installed_and");
    case "noPrevious": return t("ui.runtimes_flow.there_is_no_earlier_version_to");
  }
}

const ASSET_NAME: Record<string, () => string> = { bun: () => t("ui.runtimes_flow.bun"), camoufox: () => t("ui.runtimes_flow.camoufox") };
const assetName = (id: string): string => ASSET_NAME[id]?.() ?? id;

/** The sentence for what the host did. */
export function resultWords(r: RuntimeActResult, subject: string): string {
  switch (r.code) {
    case "started": return t("ui.runtimes_flow.the_download_started_this_page_shows", { subject });
    case "reinstallStarted": return t("ui.runtimes_flow.a_fresh_download_started_the_installed", { subject });
    case "rolledBack": return t("ui.runtimes_flow.went_back_to", { subject, value: r.detail ?? "" });
    case "cleaned": return r.removed === 0 ? t("ui.runtimes_flow.nothing_to_remove_only_the_active", { subject }) : t("ui.runtimes_flow.removed_older_version_s_and_freed", { subject, removed: r.removed ?? 0, freed: r.freedMB ?? 0 }) + ((r.kept ?? 0) > 0 ? ` ${t("ui.runtimes_flow.some_were_kept_because_they_are")}` : "");
    case "installCancelled": return t("ui.runtimes_flow.the_download_was_cancelled_what_was", { subject });
    case "noInstall": return t("ui.runtimes_flow.nothing_is_being_downloaded", { subject });
    case "refused": return t("ui.runtimes_flow.not_done_2", { subject, value: r.reason ? refusalWords(r.reason) : "" });
    case "kernelStopped": return t("ui.runtimes_flow.the_kernel_and_its_processes_are");
    case "kernelUnconfirmed": return t("ui.runtimes_flow.the_kernel_was_asked_to_stop");
    case "kernelReset": return t("ui.runtimes_flow.the_kernel_starts_again_with_empty");
    case "kernelGone": return t("ui.runtimes_flow.that_kernel_has_already_ended");
    case "noActivation": return t("ui.runtimes_flow.no_workspace_is_active_on_this");
    case "failed": return t("ui.runtimes_flow.not_done", { subject, value: r.detail ?? "" });
  }
}

const decode = (raw: Record<string, unknown>): RuntimeActResult | undefined => {
  const code: unknown = raw["code"];
  return typeof raw["ok"] === "boolean" && typeof code === "string" ? (raw as unknown as RuntimeActResult) : undefined;
};

/** Runs one action. `target` is an asset id (`bun`) or a kernel id the page listed. */
export async function runtimeAction(d: RuntimesFlowDeps, action: RuntimeAction, target: string): Promise<RuntimeActionOutcome> {
  await d.refresh();
  const facts = d.facts();
  if (!facts) {
    d.ui.warn(t("ui.runtimes_flow.the_workspace_host_has_not_answered"));
    return "refused";
  }
  let subject = assetName(target);
  if (action === "stopKernel" || action === "resetKernel") {
    const k = facts.kernels.find((x) => x.kernelId === target);
    if (!k) {
      d.ui.warn(resultWords({ ok: false, code: "kernelGone" }, subject));
      return "refused";
    }
    subject = k.runtime === "python" ? t("ui.runtimes_flow.python_kernel") : t("ui.runtimes_flow.javascript_kernel");
    const stop = action === "stopKernel";
    const running = k.cellRunning;
    const go = await d.ui.confirm(
      stop ? t("ui.runtimes_flow.stop_this", { value: subject.toLowerCase() }) : t("ui.runtimes_flow.reset_this", { value: subject.toLowerCase() }),
      stop
        ? (running ? t("ui.runtimes_flow.its_running_cell_is_interrupted_and") : t("ui.runtimes_flow.the_kernel_s_processes_are_ended"))
        : (running ? t("ui.runtimes_flow.its_running_cell_is_interrupted_then") : t("ui.runtimes_flow.the_kernel_starts_again_with_empty_2")),
      stop ? t("ui.runtimes_flow.stop_kernel") : t("ui.runtimes_flow.reset_kernel"),
    );
    if (!go) return "cancelled";
  } else {
    const a = facts.assets.find((x) => x.id === target);
    if (!a) {
      d.ui.warn(t("ui.runtimes_flow.that_program_is_no_longer_listed"));
      return "refused";
    }
    const why = action === "cancelInstall" ? (facts.pending.some((p) => p.id === target) ? null : "busy") : a.can[action];
    if (action === "cancelInstall" && why !== null) {
      d.ui.warn(resultWords({ ok: false, code: "noInstall" }, subject));
      return "refused";
    }
    if (why !== null) {
      d.ui.warn(resultWords({ ok: false, code: "refused", reason: why }, subject));
      return "refused";
    }
    const detail: Partial<Record<RuntimeAction, [string, string, string]>> = {
      reinstall: [t("ui.runtimes_flow.download_again", { subject }), t("ui.runtimes_flow.a_fresh_copy_is_downloaded_from"), t("presentation.runtimes_page.reinstall")],
      rollback: [t("ui.runtimes_flow.go_back_to_the_earlier", { subject }), t("ui.runtimes_flow.the_earlier_already_verified_version_becomes"), t("presentation.runtimes_page.roll_back")],
      cleanup: [t("ui.runtimes_flow.remove_old_versions", { subject }), t("ui.runtimes_flow.versions_that_are_neither_active_nor"), t("presentation.runtimes_page.clean_up")],
    };
    const q = detail[action];
    if (q && !(await d.ui.confirm(q[0], q[1], q[2]))) return "cancelled";
  }
  const raw: Record<string, unknown> = action !== "stopKernel" && action !== "resetKernel" && d.local?.owns(target) === true ? { ...(await d.local.act(action, target)) } : await d.host("runtimes.act", { action, target });
  const res = decode(raw);
  await d.refresh();
  if (!res) {
    d.ui.warn(t("ui.runtimes_flow.the_workspace_host_sent_an_answer"));
    return "refused";
  }
  if (res.ok) d.ui.info(resultWords(res, subject));
  else d.ui.warn(resultWords(res, subject));
  return res.ok ? "done" : "refused";
}
