// The Runtimes & Assets page: what the eval tool runs on and what CodeMCP downloaded for it, exactly as the workspace host's
// Asset Manager and Eval manager report it. Nothing is guessed: a fact the host did not send is shown as unknown, and a host that
// is not connected gets a plain statement instead of the last thing it said. No path, code, token or kernel owner is ever shown.
import { tr } from "../../i18n.js";
import { elapsed } from "../models.js";
import type { UiState } from "../models.js";
import { refusalWords } from "../runtimes-flow.js";
import type { AssetFact, KernelFact, PendingFact, RuntimeFact, RuntimesFacts } from "../../workspace/runtimes-facts.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, Item, Tone } from "./blocks.js";
import { ago, agoBare, plain } from "./copy.js";

const MiB = 1024 * 1024;
const mb = (bytes: number): string => (bytes >= 10 * MiB ? tr("{0} MB", Math.round(bytes / MiB)) : tr("{0} MB", (bytes / MiB).toFixed(1)));

function stateBadge(a: AssetFact, enabled: boolean): Badge {
  if (!enabled) return { label: tr("Turned off in settings"), tone: "neutral", icon: "circle-slash" };
  switch (a.state) {
    case "ready": return a.offline === true ? { label: tr("Ready (offline)"), tone: "warn", icon: "warning" } : { label: tr("Ready"), tone: "ok", icon: "pass" };
    case "installed": return { label: tr("Installed"), tone: "ok", icon: "pass" };
    case "missing": return { label: tr("Not installed"), tone: "neutral", icon: "circle-outline" };
    case "resolving": return { label: tr("Looking up the release"), tone: "neutral", icon: "sync" };
    case "downloading": return { label: tr("Downloading"), tone: "neutral", icon: "cloud-download" };
    case "verifying": return { label: tr("Verifying the download"), tone: "neutral", icon: "sync" };
    case "extracting": return { label: tr("Unpacking"), tone: "neutral", icon: "sync" };
    case "smokeTesting": return { label: tr("Testing the program"), tone: "neutral", icon: "sync" };
    case "failed": return { label: tr("Install failed"), tone: "error", icon: "error" };
    case "cancelled": return { label: tr("Download cancelled"), tone: "warn", icon: "circle-slash" };
    case "unsupported": return { label: tr("Not available on this platform"), tone: "warn", icon: "warning" };
    case "disabled": return { label: tr("Automatic downloads are off"), tone: "warn", icon: "circle-slash" };
  }
}

/** The measured fraction when the host knows the total size, else only the words (never an invented percentage). */
function progressOf(p: NonNullable<AssetFact["progress"]>): { value: number; text: string } | undefined {
  return p.totalBytes === undefined || p.totalBytes <= 0 ? undefined : { value: Math.min(100, Math.floor((p.receivedBytes * 100) / p.totalBytes)), text: progressText(p) };
}

function progressText(p: NonNullable<AssetFact["progress"]>): string {
  if (p.phase !== "downloading") return "";
  if (p.totalBytes === undefined || p.totalBytes <= 0) return tr("{0} received", mb(p.receivedBytes));
  const pct = Math.min(100, Math.floor((p.receivedBytes * 100) / p.totalBytes));
  const base = tr("{0} of {1} ({2}%)", mb(p.receivedBytes), mb(p.totalBytes), pct);
  return p.bytesPerSecond === undefined ? base : `${base} · ${tr("{0}/s", mb(p.bytesPerSecond))}`;
}

const runtimeName = (r: "python" | "bun"): string => (r === "python" ? tr("Python") : tr("JavaScript and TypeScript (Bun)"));

const channelWords = (c: string): string => (c === "latest" ? tr("Latest release") : c === "pinned" ? tr("Pinned version") : c === "installed" ? tr("Installed only (never download)") : c === "compatible" ? tr("Compatible versions") : plain(c, 20));

function runtimeBadge(r: RuntimeFact | undefined): Badge {
  if (!r) return { label: tr("Unknown"), tone: "neutral", icon: "question" };
  switch (r.state) {
    case "ready": return { label: tr("Ready"), tone: "ok", icon: "pass" };
    case "provisioning": return { label: tr("Being installed"), tone: "neutral", icon: "sync" };
    case "unavailable": return { label: tr("Not available"), tone: "warn", icon: "warning" };
    case "unsupported": return { label: tr("Not supported here"), tone: "warn", icon: "warning" };
    case "disabled": return { label: tr("Turned off in settings"), tone: "neutral", icon: "circle-slash" };
  }
}

const sourceWords = (s: string | undefined): string => (s === "configured" ? tr("the interpreter you chose in settings") : s === "active-env" ? tr("the active environment") : s === "project" ? tr("the project's virtual environment") : s === "system" ? tr("the system Python") : tr("an interpreter CodeMCP found"));

function bunBlocks(f: RuntimesFacts, a: AssetFact, now: number): Block[] {
  const enabled = f.settings.bun.enabled;
  const badge = stateBadge(a, enabled);
  const blocks: Block[] = [{ t: "heading", text: tr("JavaScript and TypeScript (Bun)"), level: 2 }];
  const bunRuntime = f.runtimes.find((r) => r.runtime === "bun");
  if (a.state === "unsupported") blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Bun is not available on this platform"), text: a.unsupportedReason !== undefined ? plain(a.unsupportedReason, 200) : tr("The official release has no build for this platform, so nothing is downloaded.") });
  else if (a.error !== undefined && a.error.code === "rate_limited") {
    const when = a.error.retryAtMs !== undefined ? tr(" GitHub allows another try in about {0}.", elapsed(Math.max(0, a.error.retryAtMs - now))) : "";
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("GitHub's rate limit was reached"), text: `${tr("The release could not be looked up. {0}", a.active ? tr("The installed version keeps working.") : tr("Nothing is installed yet."))}${when}` });
  } else if (a.offline === true || (a.error !== undefined && (a.error.code === "network" || a.error.code === "timeout"))) {
    blocks.push({ t: "banner", tone: "warn", icon: "debug-disconnect", title: tr("Offline or GitHub could not be reached"), text: a.active ? tr("The installed version keeps working. CodeMCP tries again later, or use Retry.") : tr("Nothing is installed yet, so JavaScript and TypeScript cannot run until a download succeeds.") });
  } else if (a.state === "failed" && a.error !== undefined) {
    blocks.push({ t: "banner", tone: "error", icon: "error", title: tr("The install failed"), text: tr("{0} (code: {1})", plain(a.error.message, 240), plain(a.error.code, 40)) });
  }
  const facts: { k: string; v: string }[] = [
    { k: tr("Status"), v: badge.label },
    { k: tr("Channel"), v: a.channel === "pinned" && f.settings.bun.tag !== "" ? tr("{0}: {1}", channelWords(a.channel), f.settings.bun.tag) : channelWords(a.channel) },
    { k: tr("Installed version"), v: a.active ? tr("{0} (release {1})", plain(a.active.version, 20), plain(a.active.tag, 30)) : tr("None") },
  ];
  if (a.active) facts.push({ k: tr("Size"), v: mb(a.active.size) }, { k: tr("Installed"), v: ago(now - a.active.installedAt) });
  if (a.target !== undefined) facts.push({ k: tr("Build for this machine"), v: plain(a.target, 30) });
  if (a.progress !== undefined && a.progress.phase === "downloading") facts.push({ k: tr("Download"), v: progressText(a.progress) });
  if (a.lastCheckedAt !== undefined) facts.push({ k: tr("Last update check"), v: ago(now - a.lastCheckedAt) });
  facts.push({ k: tr("Last known good"), v: a.previous ? tr("{0} (release {1})", plain(a.previous.version, 20), plain(a.previous.tag, 30)) : tr("No earlier version is kept") });
  if (a.installedCount > 0) facts.push({ k: tr("Versions on disk"), v: String(a.installedCount) });
  if (bunRuntime?.state === "ready" && bunRuntime.version !== undefined) facts.push({ k: tr("Reported by the runtime"), v: plain(bunRuntime.version, 20) });
  blocks.push({ t: "facts", items: facts });
  if (a.provenance !== undefined) {
    const p = a.provenance;
    blocks.push({ t: "facts", items: [
      { k: tr("Verification"), v: p.level === "github-digest" ? tr("GitHub's published SHA-256 of the release asset matched the downloaded archive ({0}).", p.level) : plain(p.level, 40) },
      { k: tr("Publisher signature"), v: p.signed ? tr("Signed") : tr("Not signed: this proves the bytes match what GitHub serves for the release, not who built them") },
      { k: tr("Source"), v: plain(p.source, 60) },
      { k: tr("Release asset"), v: tr("{0} in {1}", plain(p.assetName, 60), plain(p.tag, 40)) },
      { k: tr("SHA-256 of the archive"), v: `${plain(p.archiveSha256.slice(0, 16), 20)}…` },
      ...(p.stale ? [{ k: tr("Standing in"), v: tr("An earlier install is in use because the network could not be used") }] : []),
    ] });
  }
  const reason = (act: keyof AssetFact["can"]): string | undefined => { const r = a.can[act]; return r === null ? undefined : refusalWords(r); };
  const btn = (label: string, icon: string, action: Button["action"], act: keyof AssetFact["can"], extra: Partial<Button> = {}): Button => ({ label, icon, ...(action !== undefined ? { action } : {}), target: a.id, ...extra, ...(reason(act) !== undefined ? { disabledReason: reason(act)! } : {}) });
  blocks.push({ t: "buttons", label: tr("Bun actions"), layout: "equal", items: [
    btn(tr("Retry"), "debug-restart", "runtimes.retry", "retry", { primary: a.state === "failed" || a.state === "cancelled" || a.state === "missing" }),
    btn(tr("Reinstall"), "cloud-download", "runtimes.reinstall", "reinstall"),
    btn(tr("Roll back"), "history", "runtimes.rollback", "rollback"),
    btn(tr("Clean up"), "trash", "runtimes.cleanup", "cleanup", { danger: true }),
  ] });
  return blocks;
}

function pythonBlocks(f: RuntimesFacts): Block[] {
  const r = f.runtimes.find((x) => x.runtime === "python");
  const badge = runtimeBadge(r);
  const blocks: Block[] = [{ t: "heading", text: tr("Python"), level: 2 }];
  if (r?.state === "unavailable") blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Python is not available"), text: `${r.reason !== undefined ? `${plain(r.reason, 240).replace(/\.$/, "")}.` : tr("No usable Python was found.")} ${tr("CodeMCP never installs Python. Install Python 3 yourself or choose an interpreter in settings.")}` });
  blocks.push({ t: "facts", items: [
    { k: tr("Status"), v: badge.label },
    ...(r?.state === "ready" ? [
      { k: tr("Version"), v: plain(r.version ?? tr("unknown"), 20) },
      { k: tr("Found in"), v: `${sourceWords(r.source)}${r.venv === true && r.source !== "project" && r.source !== "active-env" ? ` (${tr("a virtual environment")})` : ""}` },
    ] : []),
    ...(r?.state === "disabled" && r.reason !== undefined ? [{ k: tr("Why"), v: tr("turned off in the codemcp.eval.python.enabled setting") }] : []),
    { k: tr("Interpreter setting"), v: f.settings.python.customInterpreter ? tr("A path is set; it is the only candidate that is tried") : tr("Empty: found automatically") },
  ] });
  return blocks;
}

function kernelItems(f: RuntimesFacts): Item[] {
  return f.kernels.map((k: KernelFact): Item => {
    const stopBtn: Button = { label: tr("Stop"), icon: "stop-circle", action: "runtimes.stopKernel", target: k.kernelId, danger: true };
    const resetBtn: Button = { label: tr("Reset"), icon: "discard", action: "runtimes.resetKernel", target: k.kernelId };
    const state: Badge = k.cellRunning ? { label: tr("A cell is running"), tone: "warn", icon: "sync" } : k.state === "starting" ? { label: tr("Starting"), tone: "neutral", icon: "sync" } : { label: tr("Idle"), tone: "ok", icon: "pass" };
    return {
      id: `kernel.${k.kernelId}`,
      title: tr("{0} kernel", runtimeName(k.runtime)),
      subtitle: `${tr("age {0}", agoBare(k.ageMs))}${k.cellRunning ? "" : ` · ${tr("idle {0}", agoBare(k.idleMs))}`}${k.persistent ? "" : ` · ${tr("single use")}`}${k.queued > 0 ? ` · ${tr("{0} cell(s) waiting", k.queued)}` : ""}`,
      status: state,
      actions: [resetBtn, stopBtn],
    };
  });
}

function pendingItems(f: RuntimesFacts, now: number): Item[] {
  return f.pending.map((p: PendingFact): Item => {
    const downloading = p.progress !== undefined && p.progress.phase === "downloading" ? p.progress : undefined;
    const measured = downloading === undefined ? undefined : progressOf(downloading);
    const started = tr("started {0}", ago(now - p.startedAt));
    return {
      id: `pending.${p.id}`,
      title: p.id === "bun" ? tr("Bun download") : tr("Download of {0}", plain(p.id, 30)),
      subtitle: downloading === undefined || measured !== undefined ? started : `${started} · ${progressText(downloading)}`,
      ...(measured !== undefined ? { progress: measured } : {}),
      status: p.state === "terminating" ? { label: tr("Stopping"), tone: "warn", icon: "sync" } : { label: tr("Running"), tone: "neutral", icon: "sync" },
      ...(p.state === "terminating" ? {} : { actions: [{ label: tr("Cancel download"), icon: "close", action: "runtimes.cancelInstall" as const, target: p.id }] }),
    };
  });
}

/** The statements of what cannot be used right now and why, each one a fact the host reported. */
function unavailable(f: RuntimesFacts): string[] {
  const out: string[] = [];
  if (!f.trusted) out.push(tr("This workspace is not trusted, so eval and the other tools that run code stay off until you trust the folder."));
  if (!f.activation) out.push(tr("No workspace is active on this host, so no kernels run. They start when an MCP client uses eval in the active workspace."));
  for (const r of f.runtimes) {
    if (r.state === "ready") continue;
    const why = r.state === "disabled" ? tr("it is turned off in settings") : r.state === "unsupported" ? tr("this platform is not supported") : r.state === "provisioning" ? tr("it is still being installed") : r.reason !== undefined ? plain(r.reason, 200) : tr("it could not be checked");
    out.push(tr("{0} cannot run: {1}.", runtimeName(r.runtime), why));
  }
  return out;
}

function summary(f: RuntimesFacts): { tone: Tone; icon: string; title: string; text: string } {
  const bun = f.runtimes.find((r) => r.runtime === "bun");
  const py = f.runtimes.find((r) => r.runtime === "python");
  const ready = [bun, py].filter((r) => r?.state === "ready").length;
  if (ready === 2) return { tone: "ok", icon: "pass-filled", title: tr("JavaScript, TypeScript and Python are ready"), text: tr("Eval can start kernels for both.") };
  if (ready === 1) return { tone: "warn", icon: "info", title: bun?.state === "ready" ? tr("JavaScript and TypeScript are ready; Python is not") : tr("Python is ready; JavaScript and TypeScript are not"), text: tr("The list below says why.") };
  return { tone: "warn", icon: "warning", title: tr("Eval has no runtime it can use right now"), text: tr("The list below says why and what you can do.") };
}

const help = (): Block => ({ t: "disclosure", summary: tr("What you should know"), open: true, blocks: [{ t: "terms", items: [
  { term: tr("Eval runs code with your permissions"), text: tr("Code an MCP client sends to eval runs as you, in a kept process on this machine. It is not a sandbox: it can read and change your files and use the network. Unless the permission mode lets it run without asking, you approve the exact code first.") },
  { term: tr("Where Bun comes from"), text: tr("Bun is downloaded from the official oven-sh/bun GitHub release into CodeMCP's private storage and checked against the SHA-256 GitHub publishes for that release. That proves the bytes match what GitHub serves; it is not a signature by the Bun team. Downloading it is a supply-chain decision you can turn off in settings.") },
  { term: tr("Python is optional"), text: tr("CodeMCP uses a Python 3 you already installed and never installs one for you. Choose an interpreter in settings or let it find one.") },
  { term: tr("Packages you install"), text: tr("Installing packages from a project (pip, bun add) runs their install code with your permissions, in a kernel's own folder or, only when asked explicitly, in the project's environment.") },
  { term: tr("Remote windows"), text: tr("In WSL, SSH and dev containers the programs run on the remote machine, so Linux builds of Bun are downloaded there, never the Windows one. The numbers on this page describe that host.") },
  { term: tr("Offline"), text: tr("Without a network, an installed version keeps working. A missing one is not downloaded; turn on automatic downloads or use Retry when you are online again.") },
] }] });

export function runtimesBlocks(st: UiState, forms: Forms): Block[] {
  const f = st.runtimes;
  const blocks: Block[] = [];
  if (!f) {
    const gone = st.snapshot.companion.state !== "connected";
    blocks.push({
      t: "banner", tone: "warn", icon: "debug-disconnect",
      title: st.runtimesError !== undefined ? tr("The runtimes could not be read") : tr("The workspace host is not connected"),
      text: st.runtimesError !== undefined ? plain(st.runtimesError, 240) : gone ? tr("Runtimes and downloads belong to the host that owns the workspace. Nothing is shown until it answers; the settings below still apply when it does.") : tr("Waiting for the workspace host. Nothing is assumed to be installed or ready."),
    });
  } else {
    const s = summary(f);
    blocks.push({ t: "banner", ...s });
    if (f.settings.problems.length > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Some settings were ignored"), text: f.settings.problems.map((p) => plain(p, 200)).join(" ") });
    blocks.push({ t: "heading", text: tr("What is unavailable, and why"), level: 2 });
    const un = unavailable(f);
    blocks.push(un.length === 0 ? { t: "text", text: tr("Nothing: every runtime is ready and a workspace is active.") } : { t: "steps", label: tr("Unavailable now"), bullets: true, items: un });
    blocks.push({ t: "text", small: true, text: tr("This host: {0}{1}.", plain(f.platform, 30), f.remote !== null ? ` · ${tr("remote ({0})", plain(f.remote, 30))}` : ` · ${tr("local")}`) });
    for (const a of f.assets) blocks.push(...bunBlocks(f, a, st.now));
    blocks.push(...pythonBlocks(f));
    if (f.grammars) blocks.push({ t: "heading", text: tr("Syntax grammars"), level: 2 }, { t: "facts", items: [
      { k: tr("Languages"), v: String(f.grammars.total) },
      { k: tr("Built in"), v: String(f.grammars.linked) },
      { k: tr("Downloaded and verified"), v: String(f.grammars.installed) },
      { k: tr("Not installed"), v: String(f.grammars.notInstalled) },
      ...(f.grammars.invalid > 0 ? [{ k: tr("Damaged"), v: String(f.grammars.invalid) }] : []),
      { k: tr("Downloads"), v: f.grammars.downloadsAllowed ? tr("Allowed after you approve each one") : tr("Off (setting codemcp.ast.downloadGrammars)") },
    ] });
    blocks.push({ t: "heading", text: tr("Active eval kernels"), level: 2 });
    blocks.push({ t: "list", label: tr("Active eval kernels"), items: kernelItems(f), empty: { title: tr("No kernels"), text: f.activation ? tr("A kernel starts when an MCP client runs code with eval and stops after it was idle for a while.") : tr("No workspace is active on this host.") } });
    blocks.push({ t: "heading", text: tr("Downloads in progress"), level: 2 });
    blocks.push({ t: "list", label: tr("Downloads in progress"), items: pendingItems(f, st.now), empty: { title: tr("No downloads running"), text: tr("Downloads also appear on the Operations page, where they can be stopped.") } });
  }
  const form = forms.get("settings.runtimes");
  if (form) blocks.push({ t: "heading", text: tr("Settings"), level: 2 }, { t: "form", form });
  blocks.push(help());
  return blocks;
}
