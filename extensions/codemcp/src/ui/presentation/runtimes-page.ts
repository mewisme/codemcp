// The Runtimes & Assets page: what the eval tool runs on and what CodeMCP downloaded for it, exactly as the workspace host's
// Asset Manager and Eval manager report it. Nothing is guessed: a fact the host did not send is shown as unknown, and a host that
// is not connected gets a plain statement instead of the last thing it said. No path, code, token or kernel owner is ever shown.
import { t } from "../../i18n.js";
import { elapsed } from "../models.js";
import type { UiState } from "../models.js";
import { refusalWords } from "../runtimes-flow.js";
import type { AssetFact, KernelFact, PendingFact, RuntimeFact, RuntimesFacts } from "../../workspace/runtimes-facts.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, Item, PageHead, Row, Tone } from "./blocks.js";
import { ago, agoBare, plain } from "./copy.js";

export const RUNTIME_TABS = ["runtimes", "kernels", "assets", "settings"] as const;
export type RuntimeTab = (typeof RUNTIME_TABS)[number];
export const isRuntimeTab = (v: unknown): v is RuntimeTab => typeof v === "string" && (RUNTIME_TABS as readonly string[]).includes(v);

const MiB = 1024 * 1024;
const mb = (bytes: number): string => (bytes >= 10 * MiB ? t("presentation.runtimes_page.value_mb", { value: Math.round(bytes / MiB) }) : t("presentation.runtimes_page.value_mb", { value: (bytes / MiB).toFixed(1) }));

function stateBadge(a: AssetFact, enabled: boolean): Badge {
  if (!enabled) return { label: t("presentation.runtimes_page.turned_off_in_settings"), tone: "neutral", icon: "circle-slash" };
  switch (a.state) {
    case "ready": return a.offline === true ? { label: t("presentation.runtimes_page.ready_offline"), tone: "warn", icon: "warning" } : { label: t("common.ready"), tone: "ok", icon: "pass" };
    case "installed": return { label: t("presentation.runtimes_page.installed"), tone: "ok", icon: "pass" };
    case "missing": return { label: t("presentation.runtimes_page.not_installed"), tone: "neutral", icon: "circle-outline" };
    case "resolving": return { label: t("presentation.runtimes_page.looking_up_the_release"), tone: "neutral", icon: "sync" };
    case "downloading": return { label: t("presentation.runtimes_page.downloading"), tone: "neutral", icon: "cloud-download" };
    case "verifying": return { label: t("presentation.runtimes_page.verifying_the_download"), tone: "neutral", icon: "sync" };
    case "extracting": return { label: t("presentation.runtimes_page.unpacking"), tone: "neutral", icon: "sync" };
    case "smokeTesting": return { label: t("presentation.runtimes_page.testing_the_program"), tone: "neutral", icon: "sync" };
    case "failed": return { label: t("presentation.runtimes_page.install_failed"), tone: "error", icon: "error" };
    case "cancelled": return { label: t("presentation.runtimes_page.download_cancelled"), tone: "warn", icon: "circle-slash" };
    case "unsupported": return { label: t("presentation.runtimes_page.not_available_on_this_platform"), tone: "warn", icon: "warning" };
    case "disabled": return { label: t("presentation.runtimes_page.automatic_downloads_are_off"), tone: "warn", icon: "circle-slash" };
  }
}

/** Phases that have a byte count worth showing: the download itself and the unpacking of a large archive. */
const measured = (p: NonNullable<AssetFact["progress"]>): boolean => p.phase === "downloading" || p.phase === "extracting";

/** The measured fraction when the host knows the total size, else only the words (never an invented percentage). */
function progressOf(p: NonNullable<AssetFact["progress"]>): { value: number; text: string } | undefined {
  return p.totalBytes === undefined || p.totalBytes <= 0 || !measured(p) ? undefined : { value: Math.min(100, Math.floor((p.receivedBytes * 100) / p.totalBytes)), text: progressText(p) };
}

function progressText(p: NonNullable<AssetFact["progress"]>): string {
  if (!measured(p)) return "";
  if (p.totalBytes === undefined || p.totalBytes <= 0) return t("presentation.runtimes_page.received", { value: mb(p.receivedBytes) });
  const pct = Math.min(100, Math.floor((p.receivedBytes * 100) / p.totalBytes));
  if (p.phase === "extracting") return t("presentation.runtimes_page.value_of_value2_unpacked_pct", { value: mb(p.receivedBytes), value2: mb(p.totalBytes), pct });
  const base = t("presentation.runtimes_page.value_of_value2_pct", { value: mb(p.receivedBytes), value2: mb(p.totalBytes), pct });
  return p.bytesPerSecond === undefined ? base : `${base} · ${t("presentation.runtimes_page.value_s", { value: mb(p.bytesPerSecond) })}`;
}

const runtimeName = (r: "python" | "bun"): string => (r === "python" ? t("presentation.runtimes_page.python") : t("presentation.runtimes_page.javascript_and_typescript_bun"));

const channelWords = (c: string): string => (c === "latest" ? t("forms.registry.latest_release") : c === "pinned" ? t("forms.registry.pinned_version") : c === "installed" ? t("forms.registry.installed_only_never_download") : c === "compatible" ? t("presentation.runtimes_page.compatible_versions") : plain(c, 20));

function runtimeBadge(r: RuntimeFact | undefined): Badge {
  if (!r) return { label: t("common.unknown_2"), tone: "neutral", icon: "question" };
  switch (r.state) {
    case "ready": return { label: t("common.ready"), tone: "ok", icon: "pass" };
    case "provisioning": return { label: t("presentation.runtimes_page.being_installed"), tone: "neutral", icon: "sync" };
    case "unavailable": return { label: t("common.not_available"), tone: "warn", icon: "warning" };
    case "unsupported": return { label: t("presentation.runtimes_page.not_supported_here"), tone: "warn", icon: "warning" };
    case "disabled": return { label: t("presentation.runtimes_page.turned_off_in_settings"), tone: "neutral", icon: "circle-slash" };
  }
}

const sourceWords = (s: string | undefined): string => (s === "managed" ? t("presentation.runtimes_page.the_python_codemcp_downloaded") : s === "configured" ? t("presentation.runtimes_page.the_interpreter_you_chose_in_settings") : s === "active-env" ? t("presentation.runtimes_page.the_active_environment") : s === "project" ? t("presentation.runtimes_page.the_project_s_virtual_environment") : s === "system" ? t("presentation.runtimes_page.the_system_python") : t("presentation.runtimes_page.an_interpreter_codemcp_found"));

/** The words that differ per downloaded program; everything else on its row is the same. */
interface AssetCopy {
  heading(): string;
  notAvailable(): string;
  nothingInstalled(): string;
  actions(): string;
}

const ASSET_COPY: Record<string, AssetCopy> = {
  bun: { heading: () => t("presentation.runtimes_page.javascript_and_typescript_bun"), notAvailable: () => t("presentation.runtimes_page.bun_is_not_available_on_this"), nothingInstalled: () => t("presentation.runtimes_page.nothing_is_installed_yet_so_javascript"), actions: () => t("presentation.runtimes_page.bun_actions") },
  python: { heading: () => t("presentation.runtimes_page.downloaded_python"), notAvailable: () => t("presentation.runtimes_page.codemcp_s_python_is_not_available"), nothingInstalled: () => t("presentation.runtimes_page.no_python_is_downloaded_your_own"), actions: () => t("presentation.runtimes_page.python_actions") },
  camoufox: { heading: () => t("presentation.runtimes_page.browser_camoufox"), notAvailable: () => t("presentation.runtimes_page.camoufox_is_not_available_on_this"), nothingInstalled: () => t("presentation.runtimes_page.nothing_is_installed_yet_so_the_browser"), actions: () => t("presentation.runtimes_page.camoufox_actions") },
};

/** Where the installed bytes came from. A matching checksum and a publisher's signature are different claims and are said apart. */
function provenanceBlocks(p: NonNullable<AssetFact["provenance"]>): Block[] {
  return [
    { t: "facts", items: [
      { k: t("presentation.runtimes_page.verification"), v: p.level === "github-digest" ? t("presentation.runtimes_page.github_s_published_sha_256_of", { level: p.level }) : plain(p.level, 40) },
      { k: t("presentation.runtimes_page.publisher_signature"), v: p.signed ? t("presentation.runtimes_page.signed") : t("presentation.runtimes_page.not_signed_this_proves_the_bytes") },
      { k: t("presentation.pages.source"), v: plain(p.source, 60) },
      { k: t("presentation.runtimes_page.release_asset"), v: t("presentation.runtimes_page.value_in_value2", { value: plain(p.assetName, 60), value2: plain(p.tag, 40) }) },
      { k: t("presentation.runtimes_page.sha_256_of_the_archive"), v: plain(p.archiveSha256, 64) },
      ...(p.stale ? [{ k: t("presentation.runtimes_page.standing_in"), v: t("presentation.runtimes_page.an_earlier_install_is_in_use") }] : []),
    ] },
    { t: "copy", label: t("presentation.runtimes_page.sha_256_of_the_archive"), text: plain(p.archiveSha256, 64) },
  ];
}

const copyFor = (id: string): AssetCopy => ASSET_COPY[id] ?? { heading: () => plain(id, 30), notAvailable: () => t("presentation.runtimes_page.not_available_on_this_platform"), nothingInstalled: () => t("presentation.runtimes_page.nothing_is_installed_yet"), actions: () => plain(id, 30) };

/** GitHub could not be asked (its rate limit, or no network): what that means for what is installed, and when to try again. */
function networkNotice(a: AssetFact, now: number, copy: AssetCopy): Block | undefined {
  if (a.state === "unsupported") return undefined;
  if (a.error !== undefined && a.error.code === "rate_limited") {
    const when = a.error.retryAtMs !== undefined ? t("presentation.runtimes_page.github_allows_another_try_in_about", { about: elapsed(Math.max(0, a.error.retryAtMs - now)) }) : "";
    return { t: "banner", tone: "warn", icon: "warning", title: t("presentation.runtimes_page.github_s_rate_limit_was_reached"), text: `${t("presentation.runtimes_page.the_release_could_not_be_looked", { value: a.active ? t("presentation.runtimes_page.the_installed_version_keeps_working") : t("presentation.runtimes_page.nothing_is_installed_yet") })}${when}` };
  }
  if (a.offline === true || (a.error !== undefined && (a.error.code === "network" || a.error.code === "timeout"))) return { t: "banner", tone: "warn", icon: "debug-disconnect", title: t("presentation.runtimes_page.offline_or_github_could_not_be"), text: a.active ? t("presentation.runtimes_page.the_installed_version_keeps_working_codemcp") : copy.nothingInstalled() };
  return undefined;
}

/** One downloaded program: its state, the install on disk, how it was verified and the buttons that act on it. */
function assetBlocks(f: RuntimesFacts, a: AssetFact, now: number): Block[] {
  const copy = copyFor(a.id);
  const isBun = a.id === "bun";
  const enabled = isBun ? f.settings.bun.enabled : a.id !== "python" || f.settings.python.enabled;
  // A missing download is nothing to act on while the machine's own Python is running the cells.
  const unneeded = a.id === "python" && a.state === "missing" && f.runtimes.some((r) => r.runtime === "python" && r.state === "ready");
  const badge = stateBadge(a, enabled);
  const blocks: Block[] = [{ t: "heading", text: copy.heading(), level: 2 }];
  const bunRuntime = isBun ? f.runtimes.find((r) => r.runtime === "bun") : undefined;
  if (a.id === "camoufox" && a.active === undefined && a.state !== "unsupported") blocks.push({ t: "banner", tone: "neutral", icon: "info", title: t("presentation.runtimes_page.a_large_download"), text: t("presentation.runtimes_page.camoufox_needs_about_0_3_to_0_7") });
  if (a.state === "unsupported") blocks.push({ t: "banner", tone: "warn", icon: "warning", title: copy.notAvailable(), text: a.unsupportedReason !== undefined ? plain(a.unsupportedReason, 200) : t("presentation.runtimes_page.the_official_release_has_no_build") });
  else {
    const notice = networkNotice(a, now, copy);
    if (notice) blocks.push(notice);
    else if (a.state === "ready" && a.error !== undefined) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.runtimes_page.the_update_did_not_finish"), text: t("presentation.runtimes_page.the_installed_version_keeps_working_value_code_code", { value: plain(a.error.message, 240), code: plain(a.error.code, 40) }) });
    else if (a.state === "failed" && a.error !== undefined) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.runtimes_page.the_install_failed"), text: t("presentation.runtimes_page.value_code_code", { value: plain(a.error.message, 240), code: plain(a.error.code, 40) }) });
  }
  const facts: { k: string; v: string }[] = [
    { k: t("common.status"), v: badge.label },
    { k: t("presentation.runtimes_page.channel"), v: a.channel === "pinned" && isBun && f.settings.bun.tag !== "" ? t("common.failure_detail", { failure: channelWords(a.channel), detail: f.settings.bun.tag }) : a.channel === "pinned" && a.active !== undefined ? t("common.failure_detail", { failure: channelWords(a.channel), detail: plain(a.active.tag, 40) }) : channelWords(a.channel) },
    { k: t("presentation.runtimes_page.installed_version"), v: a.active ? t("presentation.runtimes_page.value_release_release", { value: plain(a.active.version, 20), release: plain(a.active.tag, 30) }) : t("common.none_2") },
  ];
  if (a.active) facts.push({ k: t("presentation.logs_blocks.size"), v: mb(a.active.size) }, { k: t("presentation.runtimes_page.installed"), v: ago(now - a.active.installedAt) });
  if (a.target !== undefined) facts.push({ k: t("presentation.runtimes_page.build_for_this_machine"), v: plain(a.target, 30) });
  if (a.progress !== undefined && measured(a.progress)) facts.push({ k: a.progress.phase === "extracting" ? t("presentation.runtimes_page.unpacking") : t("presentation.runtimes_page.download"), v: progressText(a.progress) });
  if (a.lastCheckedAt !== undefined) facts.push({ k: t("presentation.runtimes_page.last_update_check"), v: ago(now - a.lastCheckedAt) });
  if (a.installedCount > 0) facts.push({ k: t("presentation.runtimes_page.versions_on_disk"), v: String(a.installedCount) });
  if (bunRuntime?.state === "ready" && bunRuntime.version !== undefined) facts.push({ k: t("presentation.runtimes_page.reported_by_the_runtime"), v: plain(bunRuntime.version, 20) });
  blocks.push({ t: "facts", items: facts });
  if (a.provenance !== undefined) blocks.push({ t: "disclosure", summary: t("presentation.runtimes_page.source_and_verification_of", { value: copy.heading() }), blocks: provenanceBlocks(a.provenance) });
  const reason = (act: keyof AssetFact["can"]): string | undefined => { const r = a.can[act]; return r === null ? undefined : refusalWords(r); };
  const btn = (label: string, icon: string, action: Button["action"], act: keyof AssetFact["can"], extra: Partial<Button> = {}): Button => ({ label, icon, ...(action !== undefined ? { action } : {}), target: a.id, ...extra, ...(reason(act) !== undefined ? { disabledReason: reason(act)! } : {}) });
  blocks.push({ t: "buttons", label: copy.actions(), layout: "equal", items: [
    btn(t("presentation.runtimes_page.retry"), "debug-restart", "runtimes.retry", "retry", { primary: a.state === "failed" || a.state === "cancelled" || (a.state === "missing" && !unneeded) }),
    btn(t("presentation.runtimes_page.reinstall"), "cloud-download", "runtimes.reinstall", "reinstall"),
  ], menu: [btn(t("presentation.runtimes_page.clean_up"), "trash", "runtimes.cleanup", "cleanup", { danger: true })] });
  return blocks;
}

function pythonBlocks(f: RuntimesFacts): Block[] {
  const r = f.runtimes.find((x) => x.runtime === "python");
  const badge = runtimeBadge(r);
  const blocks: Block[] = [{ t: "heading", text: t("presentation.runtimes_page.python"), level: 2 }];
  if (r?.state === "unavailable") blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.runtimes_page.python_is_not_available"), text: `${r.reason !== undefined ? `${plain(r.reason, 240).replace(/\.$/, "")}.` : t("presentation.runtimes_page.no_usable_python_was_found")} ${t("presentation.runtimes_page.install_python_or_let_codemcp_download_its")}` });
  blocks.push({ t: "facts", items: [
    { k: t("common.status"), v: badge.label },
    ...(r?.state === "ready" ? [
      { k: t("common.version"), v: plain(r.version ?? t("common.unknown"), 20) },
      { k: t("presentation.runtimes_page.found_in"), v: `${sourceWords(r.source)}${r.venv === true && r.source !== "project" && r.source !== "active-env" ? ` (${t("presentation.runtimes_page.a_virtual_environment")})` : ""}` },
    ] : []),
    ...(r?.state === "disabled" && r.reason !== undefined ? [{ k: t("presentation.runtimes_page.why"), v: t("presentation.runtimes_page.turned_off_in_the_codemcp_eval") }] : []),
    { k: t("presentation.runtimes_page.interpreter_setting"), v: f.settings.python.customInterpreter ? t("presentation.runtimes_page.a_path_is_set_it_is") : t("presentation.runtimes_page.empty_found_automatically") },
  ] });
  return blocks;
}

function kernelItems(f: RuntimesFacts): Item[] {
  return f.kernels.map((k: KernelFact): Item => {
    const stopBtn: Button = { label: t("common.stop"), icon: "stop-circle", action: "runtimes.stopKernel", target: k.kernelId, danger: true };
    const resetBtn: Button = { label: t("presentation.runtimes_page.reset"), icon: "discard", action: "runtimes.resetKernel", target: k.kernelId };
    // A running cell keeps Stop in reach; otherwise Reset is the everyday command and Stop waits in the menu.
    const commands = k.cellRunning ? { actions: [stopBtn], menu: [resetBtn] } : { actions: [{ ...resetBtn, iconOnly: true }], menu: [stopBtn] };
    const state: Badge = k.cellRunning ? { label: t("presentation.runtimes_page.a_cell_is_running"), tone: "warn", icon: "sync" } : k.state === "starting" ? { label: t("common.starting"), tone: "neutral", icon: "sync" } : { label: t("common.idle"), tone: "ok", icon: "pass" };
    return {
      id: `kernel.${k.kernelId}`,
      title: t("presentation.runtimes_page.value_kernel", { value: runtimeName(k.runtime) }),
      subtitle: `${t("presentation.runtimes_page.age_age", { age: agoBare(k.ageMs) })}${k.cellRunning ? "" : ` · ${t("presentation.runtimes_page.idle_idle", { idle: agoBare(k.idleMs) })}`}${k.persistent ? "" : ` · ${t("presentation.runtimes_page.single_use")}`}${k.queued > 0 ? ` · ${t("presentation.runtimes_page.cell_s_waiting", { queued: k.queued })}` : ""}`,
      status: state,
      ...commands,
    };
  });
}

function pendingItems(f: RuntimesFacts, now: number): Item[] {
  return f.pending.map((p: PendingFact): Item => {
    const shown = p.progress !== undefined && measured(p.progress) ? p.progress : undefined;
    const bar = shown === undefined ? undefined : progressOf(shown);
    const started = t("presentation.runtimes_page.started_started", { started: ago(now - p.startedAt) });
    return {
      id: `pending.${p.id}`,
      title: p.id === "bun" ? t("presentation.runtimes_page.bun_download") : p.id === "python" ? t("presentation.runtimes_page.python_download") : p.id === "camoufox" ? t("presentation.runtimes_page.camoufox_download") : t("presentation.runtimes_page.download_of", { value: plain(p.id, 30) }),
      subtitle: shown === undefined || bar !== undefined ? started : `${started} · ${progressText(shown)}`,
      ...(bar !== undefined ? { progress: bar } : {}),
      status: p.state === "terminating" ? { label: t("presentation.copy.stopping"), tone: "warn", icon: "sync" } : { label: t("common.running"), tone: "neutral", icon: "sync" },
      ...(p.state === "terminating" ? {} : { actions: [{ label: t("presentation.runtimes_page.cancel_download"), icon: "close", action: "runtimes.cancelInstall" as const, target: p.id }] }),
    };
  });
}

/** Why a runtime cannot run, as the host reported it; undefined when it is ready. */
function cannotRun(r: RuntimeFact): string | undefined {
  if (r.state === "ready") return undefined;
  const why = r.state === "disabled" ? t("presentation.runtimes_page.it_is_turned_off_in_settings") : r.state === "unsupported" ? t("presentation.runtimes_page.this_platform_is_not_supported") : r.state === "provisioning" ? t("presentation.runtimes_page.it_is_still_being_installed") : r.reason !== undefined ? plain(r.reason, 200) : t("presentation.runtimes_page.it_could_not_be_checked");
  return t("presentation.runtimes_page.cannot_run", { value: runtimeName(r.runtime), why });
}

/** What is wrong or partly wrong; undefined when both runtimes are ready (nothing to say then). */
function summary(f: RuntimesFacts): { tone: Tone; icon: string; title: string; text: string } | undefined {
  const bun = f.runtimes.find((r) => r.runtime === "bun");
  const py = f.runtimes.find((r) => r.runtime === "python");
  const ready = [bun, py].filter((r) => r?.state === "ready").length;
  // A runtime still being installed already shows its own progress.
  if (ready === 2 || (ready === 1 && (bun?.state === "provisioning" || py?.state === "provisioning"))) return undefined;
  if (ready === 1) return { tone: "warn", icon: "info", title: bun?.state === "ready" ? t("presentation.runtimes_page.javascript_and_typescript_are_ready_python") : t("presentation.runtimes_page.python_is_ready_javascript_and_typescript"), text: t("presentation.runtimes_page.the_list_below_says_why") };
  return { tone: "warn", icon: "warning", title: t("presentation.runtimes_page.eval_has_no_runtime_it_can"), text: t("presentation.runtimes_page.the_list_below_says_why_and") };
}

const INSTALLING: ReadonlySet<AssetFact["state"]> = new Set(["resolving", "downloading", "verifying", "extracting"]);
const assetsTab = (label: string): Button => ({ label, action: "ui.runtimes.tab", target: "assets" });
const shortName = (id: string): string => (id === "bun" ? "Bun" : id === "python" ? "Python" : id === "camoufox" ? "Camoufox" : plain(id, 30));

/** A download being measured: the bar, the bytes and the speed, and Cancel while it can still be stopped. */
function downloadCard(id: string, text: string, status: Badge, progress: AssetFact["progress"], pending: PendingFact | undefined): Block {
  const shown = progress ?? pending?.progress;
  const bar = shown === undefined ? undefined : progressOf(shown);
  const body: Block[] = bar !== undefined
    ? [{ t: "progress", value: bar.value, text: bar.text, aside: `${bar.value}%`, label: t("presentation.runtimes_page.download_of", { value: shortName(id) }) }]
    : shown !== undefined && measured(shown) ? [{ t: "text", small: true, text: progressText(shown) }] : [];
  const cancel: Button[] = pending && pending.state !== "terminating" ? [{ label: t("presentation.runtimes_page.cancel_download"), icon: "close", action: "runtimes.cancelInstall", target: pending.id }] : [];
  return { t: "card", tone: "neutral", icon: "cloud-download", title: shortName(id), text, status, buttons: cancel, ...(body.length > 0 ? { body } : {}) };
}

/** Bun or Python: one row when it is fine, a card while it downloads or when the next step is to try the install again. */
function runtimeEntry(f: RuntimesFacts, id: "bun" | "python", primary: boolean): { block?: Block; row?: Row } {
  const r = f.runtimes.find((x) => x.runtime === id);
  const a = f.assets.find((x) => x.id === id);
  const enabled = id === "bun" ? f.settings.bun.enabled : f.settings.python.enabled;
  const about = id === "bun" ? t("presentation.runtimes_page.javascript_and_typescript") : t("presentation.runtimes_page.python");
  if (a && INSTALLING.has(a.state) && enabled) return { block: downloadCard(id, a.target !== undefined ? `${about} · ${plain(a.target, 30)}` : about, stateBadge(a, enabled), a.progress, f.pending.find((p) => p.id === id)) };
  const broken = a && enabled && r?.state !== "ready" && (a.state === "failed" || a.state === "cancelled" || a.state === "missing");
  const why = r ? cannotRun(r) : undefined;
  if (broken) {
    const refusal = a.can.retry;
    const retry: Button = { label: t("presentation.runtimes_page.retry"), icon: "debug-restart", action: "runtimes.retry", target: id, primary, ...(refusal !== null ? { disabledReason: refusalWords(refusal) } : {}) };
    const error = a.error !== undefined ? ` ${t("presentation.runtimes_page.value_code_code", { value: plain(a.error.message, 240), code: plain(a.error.code, 40) })}` : "";
    return { block: { t: "card", tone: a.state === "failed" ? "error" : "warn", icon: "terminal", title: shortName(id), text: `${why ?? ""}${error}`.trim(), status: stateBadge(a, enabled), buttons: [retry], link: assetsTab(t("common.details")) } };
  }
  const version = r?.state === "ready" ? r.version : undefined;
  const where = r?.state === "ready" && id === "python" ? sourceWords(r.source) : a?.target !== undefined ? plain(a.target, 30) : undefined;
  return { row: {
    id: `runtime.${id}`,
    icon: "terminal",
    title: version !== undefined ? `${shortName(id)} ${plain(version, 20)}` : shortName(id),
    text: why ?? (where !== undefined ? `${about} · ${where}` : about),
    status: a?.state === "ready" && a.offline === true ? stateBadge(a, enabled) : runtimeBadge(r),
    go: assetsTab(shortName(id)),
  } };
}

function grammarRow(g: NonNullable<RuntimesFacts["grammars"]>): Row {
  return {
    id: "asset.grammars",
    icon: "file-code",
    title: t("presentation.runtimes_page.syntax_grammars"),
    text: t("presentation.runtimes_page.languages_total", { count: g.total }),
    status: g.invalid > 0 ? { label: t("presentation.runtimes_page.damaged"), tone: "warn", icon: "warning" } : { label: t("presentation.runtimes_page.installed"), tone: "ok", icon: "pass" },
    go: assetsTab(t("presentation.runtimes_page.syntax_grammars")),
  };
}

function runtimesTab(f: RuntimesFacts, now: number): Block[] {
  const blocks: Block[] = [];
  const s = summary(f);
  if (s) blocks.push({ t: "banner", ...s });
  if (f.settings.problems.length > 0) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.runtimes_page.some_settings_were_ignored"), text: f.settings.problems.map((p) => plain(p, 200)).join(" ") });
  if (!f.trusted) blocks.push({ t: "banner", tone: "warn", icon: "shield", title: t("presentation.runtimes_page.this_workspace_is_not_trusted_so") });
  for (const a of f.assets) {
    const notice = networkNotice(a, now, copyFor(a.id));
    if (notice) blocks.push(notice);
  }
  // Bun and Python first; neighbouring rows share one list, a card stands on its own.
  let rows: Row[] = [];
  const flush = (label: string): void => { if (rows.length > 0) { blocks.push({ t: "rows", label, items: rows }); rows = []; } };
  let primary = true;
  for (const id of ["bun", "python"] as const) {
    const e = runtimeEntry(f, id, primary);
    if (e.row) rows.push(e.row);
    if (e.block) { flush(t("presentation.runtimes_page.runtimes")); blocks.push(e.block); if (e.block.t === "card" && e.block.buttons?.some((b) => b.primary)) primary = false; }
  }
  flush(t("presentation.runtimes_page.runtimes"));
  const cards = new Set(["bun", "python", ...f.assets.map((a) => a.id)]);
  for (const p of f.pending) if (!cards.has(p.id)) blocks.push(downloadCard(p.id, t("presentation.runtimes_page.downloads_in_progress"), p.state === "terminating" ? { label: t("presentation.copy.stopping"), tone: "warn", icon: "sync" } : { label: t("common.running"), tone: "neutral", icon: "sync" }, p.progress, p));
  const others = f.assets.filter((a) => a.id !== "bun" && a.id !== "python");
  if (others.length > 0 || f.grammars) {
    blocks.push({ t: "heading", text: t("presentation.runtimes_page.other_assets"), level: 2 });
    const label = t("presentation.runtimes_page.other_assets");
    if (f.grammars) rows.push(grammarRow(f.grammars));
    for (const a of others) {
      const about = a.id === "camoufox" ? t("presentation.runtimes_page.browser_engine") : (a.target !== undefined ? plain(a.target, 30) : "");
      if (INSTALLING.has(a.state)) { flush(label); blocks.push(downloadCard(a.id, about, stateBadge(a, true), a.progress, f.pending.find((p) => p.id === a.id))); continue; }
      const detail = a.active !== undefined ? plain(a.active.version, 30) : a.id === "camoufox" && a.state !== "unsupported" ? t("presentation.runtimes_page.a_large_download") : "";
      rows.push({ id: `asset.${a.id}`, icon: a.id === "camoufox" ? "browser" : "package", title: shortName(a.id), text: [about, detail].filter((x) => x !== "").join(" · "), status: stateBadge(a, true), go: assetsTab(shortName(a.id)) });
    }
    flush(label);
  }
  if (f.assets.length > 0) {
    const sources = f.assets.flatMap((a): Block[] => (a.provenance === undefined ? [] : [{ t: "heading", text: shortName(a.id), level: 3 }, ...provenanceBlocks(a.provenance)]));
    blocks.push({ t: "heading", text: t("presentation.runtimes_page.installation_details"), level: 2 });
    blocks.push({ t: "disclosure", summary: t("presentation.runtimes_page.source_and_verification"), blocks: sources.length > 0 ? sources : [{ t: "text", small: true, text: t("presentation.runtimes_page.nothing_is_installed_yet") }] });
  }
  return blocks;
}

function kernelsTab(f: RuntimesFacts): Block[] {
  return [{ t: "list", label: t("presentation.runtimes_page.active_eval_kernels"), items: kernelItems(f), empty: { title: t("presentation.runtimes_page.no_active_kernels"), text: t("presentation.runtimes_page.a_kernel_starts_when_code_is_run") } }];
}

function assetsTabBlocks(f: RuntimesFacts, now: number): Block[] {
  const blocks: Block[] = [];
  for (const a of f.assets) blocks.push(...assetBlocks(f, a, now));
  blocks.push(...pythonBlocks(f));
  if (f.grammars) blocks.push({ t: "heading", text: t("presentation.runtimes_page.syntax_grammars"), level: 2 }, { t: "facts", items: [
    { k: t("presentation.runtimes_page.languages"), v: String(f.grammars.total) },
    { k: t("presentation.runtimes_page.built_in"), v: String(f.grammars.linked) },
    { k: t("presentation.runtimes_page.downloaded_and_verified"), v: String(f.grammars.installed) },
    { k: t("presentation.runtimes_page.not_installed"), v: String(f.grammars.notInstalled) },
    ...(f.grammars.invalid > 0 ? [{ k: t("presentation.runtimes_page.damaged"), v: String(f.grammars.invalid) }] : []),
    { k: t("presentation.runtimes_page.downloads"), v: f.grammars.downloadsAllowed ? t("presentation.runtimes_page.allowed_after_you_approve_each_one_label") : t("presentation.runtimes_page.off_setting_codemcp_ast_downloadgrammars") },
  ] });
  const pending = pendingItems(f, now);
  if (pending.length > 0) blocks.push({ t: "heading", text: t("presentation.runtimes_page.downloads_in_progress"), level: 2 }, { t: "list", label: t("presentation.runtimes_page.downloads_in_progress"), items: pending });
  return blocks;
}

export function runtimesHead(): PageHead {
  return { buttons: [{ label: t("presentation.runtimes_page.download_settings"), icon: "gear", action: "ui.runtimes.tab", target: "settings" }] };
}

export function runtimesBlocks(st: UiState, forms: Forms, tab: RuntimeTab): Block[] {
  const f = st.runtimes;
  const item = (id: RuntimeTab, label: string, count?: number) => ({ label, ...(count === undefined ? {} : { count }), action: "ui.runtimes.tab" as const, target: id, active: tab === id });
  const blocks: Block[] = [{ t: "filters", tabs: true, label: t("presentation.runtimes_page.runtimes"), items: [
    item("runtimes", t("presentation.runtimes_page.runtimes")),
    item("kernels", t("presentation.runtimes_page.kernels"), f?.kernels.length),
    item("assets", t("presentation.runtimes_page.assets")),
  ] }];
  if (tab === "settings") {
    const form = forms.get("settings.runtimes");
    blocks.push({ t: "heading", text: t("presentation.runtimes_page.download_settings"), level: 2 });
    blocks.push(form ? { t: "form", form } : { t: "text", text: t("common.loading") });
    return blocks;
  }
  if (!f) {
    const gone = st.snapshot.companion.state !== "connected";
    blocks.push({
      t: "banner", tone: "warn", icon: "debug-disconnect",
      title: st.runtimesError !== undefined ? t("presentation.runtimes_page.the_runtimes_could_not_be_read") : t("presentation.runtimes_page.the_workspace_host_is_not_connected"),
      text: st.runtimesError !== undefined ? plain(st.runtimesError, 240) : gone ? t("presentation.runtimes_page.runtimes_and_downloads_belong_to_the") : t("presentation.runtimes_page.waiting_for_the_workspace_host_nothing"),
    });
    if (tab === "runtimes") blocks.push({ t: "rows", label: t("presentation.runtimes_page.runtimes"), items: (["bun", "python"] as const).map((id): Row => ({ id: `runtime.${id}`, icon: "terminal", title: shortName(id), status: runtimeBadge(undefined) })) });
    return blocks;
  }
  if (tab === "kernels") blocks.push(...kernelsTab(f));
  else if (tab === "assets") blocks.push(...assetsTabBlocks(f, st.now));
  else blocks.push(...runtimesTab(f, st.now));
  return blocks;
}
