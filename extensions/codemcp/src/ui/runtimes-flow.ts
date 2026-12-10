// What happens when the person uses a button on the Runtimes & Assets page (or the matching command): the page's own facts
// are checked first, anything that discards something asks through a native Quick Pick, and only then does the workspace host
// get the request, which checks everything again against its live state. Free of `vscode` so the rules can be tested.
import { tr } from "../i18n.js";
import type { RuntimeAction, RuntimeActResult, RefusalReason, RuntimesFacts } from "../workspace/runtimes-facts.js";

export interface RuntimesFlowDeps {
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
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
    case "turnedOff": return tr("Bun is turned off in settings (codemcp.eval.bun.enabled).");
    case "installedChannel": return tr("The Installed only channel never downloads. Choose another release channel in settings (codemcp.eval.bun.releaseChannel).");
    case "unsupported": return tr("There is no build of it for this platform.");
    case "busy": return tr("An install is already running. Wait for it or cancel it first.");
    case "alreadyReady": return tr("Nothing failed: it is installed and ready. Use Reinstall to download it again.");
    case "noPrevious": return tr("There is no earlier version to go back to.");
  }
}

const ASSET_NAME: Record<string, () => string> = { bun: () => tr("Bun") };
const assetName = (id: string): string => ASSET_NAME[id]?.() ?? id;

/** The sentence for what the host did. */
export function resultWords(r: RuntimeActResult, subject: string): string {
  switch (r.code) {
    case "started": return tr("{0}: the download started. This page shows its progress.", subject);
    case "reinstallStarted": return tr("{0}: a fresh download started. The installed version keeps working until the new one is verified.", subject);
    case "rolledBack": return tr("{0}: went back to {1}.", subject, r.detail ?? "");
    case "cleaned": return r.removed === 0 ? tr("{0}: nothing to remove. Only the active and the previous version are kept.", subject) : tr("{0}: removed {1} older version(s) and freed {2} MB.", subject, r.removed ?? 0, r.freedMB ?? 0) + ((r.kept ?? 0) > 0 ? ` ${tr("Some were kept because they are in use.")}` : "");
    case "installCancelled": return tr("{0}: the download was cancelled. What was installed before is untouched.", subject);
    case "noInstall": return tr("{0}: nothing is being downloaded.", subject);
    case "refused": return tr("{0}: not done. {1}", subject, r.reason ? refusalWords(r.reason) : "");
    case "kernelStopped": return tr("The kernel and its processes are gone.");
    case "kernelUnconfirmed": return tr("The kernel was asked to stop, but its end could not be confirmed. Check the Operations page.");
    case "kernelReset": return tr("The kernel starts again with empty variables.");
    case "kernelGone": return tr("That kernel has already ended.");
    case "noActivation": return tr("No workspace is active on this host, so there are no kernels.");
    case "failed": return tr("{0}: not done ({1}).", subject, r.detail ?? "");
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
    d.ui.warn(tr("The workspace host has not answered, so nothing was changed."));
    return "refused";
  }
  let subject = assetName(target);
  if (action === "stopKernel" || action === "resetKernel") {
    const k = facts.kernels.find((x) => x.kernelId === target);
    if (!k) {
      d.ui.warn(resultWords({ ok: false, code: "kernelGone" }, subject));
      return "refused";
    }
    subject = k.runtime === "python" ? tr("Python kernel") : tr("JavaScript kernel");
    const stop = action === "stopKernel";
    const running = k.cellRunning;
    const go = await d.ui.confirm(
      stop ? tr("Stop this {0}?", subject.toLowerCase()) : tr("Reset this {0}?", subject.toLowerCase()),
      stop
        ? (running ? tr("Its running cell is interrupted and the kernel's processes are ended. Its variables are lost. Nothing in your files is undone.") : tr("The kernel's processes are ended and its variables are lost. Nothing in your files is undone."))
        : (running ? tr("Its running cell is interrupted, then the kernel starts again with empty variables. Nothing in your files is undone.") : tr("The kernel starts again with empty variables. Nothing in your files is undone.")),
      stop ? tr("Stop kernel") : tr("Reset kernel"),
    );
    if (!go) return "cancelled";
  } else {
    const a = facts.assets.find((x) => x.id === target);
    if (!a) {
      d.ui.warn(tr("That program is no longer listed."));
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
      reinstall: [tr("Download {0} again?", subject), tr("A fresh copy is downloaded from the official release and checked against its published SHA-256 before it replaces the active one. The installed version keeps working until then."), tr("Reinstall")],
      rollback: [tr("Go back to the earlier {0}?", subject), tr("The earlier, already verified version becomes the active one. Running kernels keep the version they started with."), tr("Roll back")],
      cleanup: [tr("Remove old {0} versions?", subject), tr("Versions that are neither active nor the previous one are deleted from private storage. The active and the previous version are kept."), tr("Clean up")],
    };
    const q = detail[action];
    if (q && !(await d.ui.confirm(q[0], q[1], q[2]))) return "cancelled";
  }
  const raw = await d.host("runtimes.act", { action, target });
  const res = decode(raw);
  await d.refresh();
  if (!res) {
    d.ui.warn(tr("The workspace host sent an answer this editor could not read."));
    return "refused";
  }
  if (res.ok) d.ui.info(resultWords(res, subject));
  else d.ui.warn(resultWords(res, subject));
  return res.ok ? "done" : "refused";
}
