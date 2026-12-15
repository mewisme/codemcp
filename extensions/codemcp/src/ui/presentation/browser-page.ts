// What the Browser hub says, as plain data derived from the gateway's owner methods (`profiles.list`, `browser.sessions`,
// `browser.status`) and the Camoufox program as the Asset Manager reports it. One engine runs every browser tool: Camoufox. The
// page never claims more than the gateway said: a fact that was not reported is shown as unknown, a missing program as missing,
// and no path, cookie, page address or page content is ever in a block. A managed agent's profile is listed apart and read-only:
// it is not one the browser tools can use. Every text that came from a caller or the gateway passes `plain`.
import { t } from "../../i18n.js";
import { isCamoufoxSession, toolProfiles, grantRef, type BrowserHub, type ProfileRow, type SessionRow } from "../browser-hub.js";
import type { UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Badge, Block, GridRow, Item, Tone } from "./blocks.js";
import { agoBare, plain } from "./copy.js";
import { attached } from "./selectors.js";
import type { AssetFact } from "../../workspace/runtimes-facts.js";

export const BROWSER_TABS = ["overview", "profiles", "sessions", "settings"] as const;
export type BrowserTab = (typeof BROWSER_TABS)[number];
export const isBrowserTab = (v: unknown): v is BrowserTab => typeof v === "string" && (BROWSER_TABS as readonly string[]).includes(v);

const badge = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const modeWord = (headless: boolean | null): string => (headless === null ? t("common.unknown_2") : headless ? t("presentation.browser_page.headless") : t("presentation.browser_page.headed"));

const tabLabel = (tab: BrowserTab): string => (tab === "overview" ? t("common.overview") : tab === "profiles" ? t("presentation.browser_page.profiles") : tab === "sessions" ? t("presentation.browser_page.sessions") : t("presentation.pages.settings"));
const tabs = (tab: BrowserTab, hub: BrowserHub | undefined): Block => ({
  t: "filters", tabs: true, label: t("presentation.browser_page.browser_sections"),
  items: BROWSER_TABS.map((id) => ({ label: tabLabel(id), action: "ui.browser.tab" as const, target: id, active: id === tab, ...(id === "profiles" && hub ? { count: hub.profiles.length } : id === "sessions" && hub ? { count: hub.sessions.length } : {}) })),
});

/** The state of the browser program in words, from the Asset Manager's own state names. */
export function runtimeBadge(a: AssetFact | undefined): Badge {
  if (!a) return badge(t("common.unknown_2"), "neutral", "question");
  switch (a.state) {
    case "ready": return a.offline === true ? badge(t("presentation.runtimes_page.ready_offline"), "warn", "warning") : badge(t("common.ready"), "ok", "pass");
    case "installed": return badge(t("presentation.runtimes_page.installed"), "ok", "pass");
    case "missing": return badge(t("presentation.runtimes_page.not_installed"), "neutral", "circle-outline");
    case "resolving": return badge(t("presentation.runtimes_page.looking_up_the_release"), "neutral", "sync");
    case "downloading": return badge(t("presentation.runtimes_page.downloading"), "neutral", "cloud-download");
    case "verifying": return badge(t("presentation.runtimes_page.verifying_the_download"), "neutral", "sync");
    case "extracting": return badge(t("presentation.runtimes_page.unpacking"), "neutral", "sync");
    case "smokeTesting": return badge(t("presentation.runtimes_page.testing_the_program"), "neutral", "sync");
    case "failed": return badge(t("presentation.runtimes_page.install_failed"), "error", "error");
    case "cancelled": return badge(t("presentation.runtimes_page.download_cancelled"), "warn", "circle-slash");
    case "unsupported": return badge(t("presentation.runtimes_page.not_available_on_this_platform"), "warn", "warning");
    case "disabled": return badge(t("presentation.runtimes_page.automatic_downloads_are_off"), "warn", "circle-slash");
  }
}

const usable = (a: AssetFact | undefined): boolean => a?.state === "ready" || a?.state === "installed";

/** The banner that opens the Overview: whether the engine can run now, and where to fix it when it cannot. */
function runtimeBanner(st: UiState, hub: BrowserHub | undefined): Block {
  const toRuntimes: Button = { label: t("presentation.browser_page.open_runtimes_assets"), icon: "cloud-download", route: "runtimes" };
  if (!attached(st.snapshot)) return { t: "banner", tone: "neutral", icon: "debug-disconnect", title: t("presentation.copy.not_tested_in_this_window"), text: t("presentation.selectors.the_gateway_is_not_attached_so") };
  if (!hub) return { t: "banner", tone: "neutral", icon: st.browserHubError ? "warning" : "sync", title: st.browserHubError ? t("presentation.browser_page.the_browser_hub_is_unavailable") : t("common.checking"), ...(st.browserHubError ? { text: plain(st.browserHubError, 240) } : {}) };
  const a = hub.camoufox;
  const b = runtimeBadge(a);
  const version = a?.active?.version;
  if (usable(a)) return { t: "banner", tone: "ok", icon: "pass-filled", title: version ? t("presentation.browser_page.camoufox_version_is_ready", { version: plain(version, 40) }) : t("presentation.browser_page.camoufox_is_ready"), text: t("presentation.browser_page.every_browser_tool_runs_on_it_nothing_else_is_started_in_its_place") };
  const why = a?.error ? plain(a.error.message, 200) : a?.unsupportedReason ? plain(a.unsupportedReason, 200) : undefined;
  const tone: Tone = a?.state === "failed" ? "error" : b.tone;
  return { t: "banner", tone: tone === "ok" ? "neutral" : tone, icon: b.icon, title: t("presentation.browser_page.camoufox_state", { state: b.label }), text: why ?? (a?.state === "downloading" || a?.state === "resolving" || a?.state === "verifying" || a?.state === "extracting" || a?.state === "smokeTesting" ? t("presentation.browser_page.the_browser_is_being_installed_progress_is_on_the_runtimes_page") : t("presentation.browser_page.install_it_in_runtimes_assets_browser_tools_cannot_open_a_page_without_it")), actions: a?.state === "unsupported" ? [] : [{ ...toRuntimes, primary: true }] };
}

/** Whether the browser tools use Camoufox now: they do only when the engine setting names it. */
const toolEngine = (hub: BrowserHub): string | undefined => hub.status?.backend;

function overview(st: UiState, hub: BrowserHub | undefined): Block[] {
  const blocks: Block[] = [runtimeBanner(st, hub)];
  if (!hub) return blocks;
  const engine = toolEngine(hub);
  if (engine !== undefined && engine !== "camoufox") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.browser_page.the_browser_tools_do_not_use_camoufox_yet"), text: t("presentation.browser_page.they_still_use_another_browser_engine_choose_camoufox_in_settings"), actions: [{ label: t("presentation.browser_page.use_camoufox"), icon: "check", action: "browser.useCamoufox", primary: true }] });
  }
  const tabsOpen = hub.sessions.reduce((n, s) => n + s.tabIds.length, 0);
  const watched = hub.sessions.reduce((n, s) => n + s.viewers, 0);
  blocks.push({ t: "metrics", label: t("presentation.browser_page.browser_in_numbers"), items: [
    { label: t("presentation.browser_page.profiles"), value: String(toolProfiles(hub).length), icon: "account" },
    { label: t("presentation.browser_page.sessions"), value: String(hub.sessions.length), icon: "window" },
    { label: t("presentation.browser_page.tabs"), value: String(tabsOpen), icon: "browser" },
    { label: t("presentation.browser_page.live_views"), value: String(watched), icon: "eye" },
  ] });
  const managed = hub.profiles.filter((p) => p.kind === "managed-agent").length;
  blocks.push({ t: "facts", items: [
    { k: t("presentation.browser_page.browser_engine"), v: t("presentation.browser_page.camoufox") },
    { k: t("presentation.browser_page.program"), v: runtimeBadge(hub.camoufox).label },
    ...(hub.camoufox?.active?.version ? [{ k: t("presentation.browser_page.version"), v: plain(hub.camoufox.active.version, 40) }] : []),
    { k: t("presentation.browser_page.private_sessions_start"), v: hub.status?.privateHeadless === undefined ? t("common.not_reported") : modeWord(hub.status.privateHeadless) },
    { k: t("presentation.browser_page.profiles_of_agent_backends"), v: String(managed) },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.browser_page.signing_in_to_a_provider_is_done_under_agent_backends_not_here") });
  const acts: Button[] = [
    { label: t("presentation.browser_page.open_runtimes_assets"), icon: "cloud-download", route: "runtimes", group: "go" },
    { label: t("presentation.browser_page.open_agent_backends"), icon: "server-environment", route: "backends", group: "go" },
    { label: t("presentation.pages.test"), icon: "beaker", action: "browser.test", group: "test", ...(engine === "camoufox" && usable(hub.camoufox) ? {} : { disabledReason: t("presentation.browser_page.install_camoufox_and_use_it_for_the_browser_tools_first") }) },
    ...(hub.sessions.length > 0 ? [{ label: t("presentation.pages.close_all_sessions"), icon: "close-all", action: "browser.closeAll" as const, danger: true, group: "danger" }] : []),
  ];
  blocks.push({ t: "buttons", label: t("presentation.pages.browser_actions"), items: acts });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ profiles

const noWindow = (p: ProfileRow): string => modeWord(p.headless);

function profileItem(p: ProfileRow, st: UiState): Item {
  const meta = [
    t("presentation.browser_page.starts_mode", { mode: noWindow(p) }),
    p.grants.length === 0 ? t("presentation.browser_page.no_caller_has_access") : t("presentation.browser_page.callers_with_access", { count: p.grants.length }),
    ...(p.createdMs > 0 ? [t("presentation.browser_page.created_ago", { ago: agoBare(st.now - p.createdMs) })] : []),
  ];
  return {
    id: `profile.${p.profileId}`,
    title: plain(p.label, 80),
    subtitle: t("presentation.browser_page.profile_that_keeps_its_sign_ins"),
    status: p.liveSessions.length > 0 ? badge(t("presentation.browser_page.in_use_by_sessions", { count: p.liveSessions.length }), "ok", "sync") : badge(t("presentation.browser_page.not_in_use"), "neutral", "circle-outline"),
    meta,
    actions: [
      { label: t("presentation.browser_page.give_a_caller_access"), icon: "add", action: "browser.profile.grant", target: p.profileId, group: "access" },
      { label: t("presentation.browser_page.change_the_mode"), icon: "window", action: "browser.profile.setMode", target: p.profileId, group: "mode" },
      { label: t("presentation.browser_page.delete_the_profile"), icon: "trash", action: "browser.profile.delete", target: p.profileId, danger: true, group: "danger" },
    ],
  };
}

/** One row per caller that may use a tool profile, with the button that takes the access away. */
function accessGrid(profiles: readonly ProfileRow[]): Block {
  const rows: GridRow[] = profiles.flatMap((p) => p.grants.map((g): GridRow => ({
    id: `grant.${p.profileId}.${grantRef(g)}`,
    cells: [{ text: plain(p.label, 60), strong: true }, { text: plain(g, 80) }],
    actions: [{ label: t("presentation.browser_page.take_access_away"), icon: "close", action: "browser.profile.revoke", target: `${p.profileId}:${grantRef(g)}`, danger: true }],
  })));
  return { t: "grid", label: t("presentation.browser_page.who_may_use_which_profile"), head: [t("presentation.browser_page.profile"), t("presentation.browser_page.caller")], rows, pagination: false, compact: true, empty: { title: t("presentation.browser_page.no_caller_has_access_to_a_profile"), text: t("presentation.browser_page.give_a_caller_access_so_the_browser_tools_can_open_a_profile") } };
}

function managedProfileItem(p: ProfileRow): Item {
  return {
    id: `managed.${p.profileId}`,
    title: plain(p.label, 80),
    subtitle: t("presentation.browser_page.managed_agent_profile"),
    status: p.liveSessions.length > 0 ? badge(t("presentation.browser_page.in_use_by_sessions", { count: p.liveSessions.length }), "ok", "sync") : badge(t("presentation.browser_page.not_in_use"), "neutral", "circle-outline"),
    meta: [t("presentation.browser_page.starts_mode", { mode: noWindow(p) })],
    text: t("presentation.browser_page.it_belongs_to_an_agent_backend_and_the_browser_tools_cannot_use_it"),
  };
}

function profiles(st: UiState, hub: BrowserHub | undefined): Block[] {
  if (!hub) return unavailable(st);
  const mine = toolProfiles(hub);
  const managed = hub.profiles.filter((p) => p.kind === "managed-agent");
  const blocks: Block[] = [
    { t: "text", small: true, text: t("presentation.browser_page.a_profile_keeps_cookies_and_sign_ins_between_sessions_a_tool_may_open_it_only_after_you_give_it_access") },
    { t: "buttons", label: t("presentation.browser_page.profile_actions"), items: [{ label: t("presentation.browser_page.create_a_profile"), icon: "add", action: "browser.profile.create", primary: true }] },
    { t: "list", label: t("presentation.browser_page.profiles"), items: mine.map((p) => profileItem(p, st)), layout: "rows", actionLayout: "card", empty: { title: t("presentation.browser_page.no_profile_yet"), text: t("presentation.browser_page.without_one_every_browser_session_starts_private_and_leaves_nothing_behind") } },
  ];
  if (mine.some((p) => p.grants.length > 0) || mine.length > 0) blocks.push(accessGrid(mine));
  if (managed.length > 0) {
    blocks.push({ t: "heading", text: t("presentation.browser_page.profiles_of_agent_backends"), level: 2 });
    blocks.push({ t: "list", label: t("presentation.browser_page.profiles_of_agent_backends"), items: managed.map(managedProfileItem), layout: "rows" });
  }
  return blocks;
}

// ------------------------------------------------------------------------------------------------ sessions

const sessionKind = (s: SessionRow): string => (s.profileKind === "managed-agent" ? t("presentation.browser_page.managed_agent_profile") : s.profileKind === "tool-persisted" ? t("presentation.browser_page.profile_that_keeps_its_sign_ins") : t("presentation.browser_page.private_session"));

function sessionStatus(s: SessionRow): Badge {
  if (s.status === "closing") return badge(t("presentation.browser_page.closing"), "warn", "sync");
  if (s.controlled) return badge(t("presentation.browser_page.you_control_it"), "warn", "debug-pause");
  return badge(modeWord(s.headless), "ok", s.headless === false ? "window" : "terminal");
}

function sessionItem(s: SessionRow, hub: BrowserHub, st: UiState): Item {
  const owner = plain(s.owner, 60);
  /** The mode a restart would start in: the other one. */
  const toHeadless = s.headless === null ? undefined : !s.headless;
  const viewerOff = !isCamoufoxSession(s) ? t("presentation.browser_page.only_camoufox_sessions_have_a_live_view") : s.status === "closing" ? t("presentation.browser_page.the_session_is_closing") : undefined;
  const restartOff = s.profileId === null || s.headless === null ? t("presentation.browser_page.a_private_session_has_no_profile_to_restart_on") : s.profileKind === "managed-agent" ? t("presentation.browser_page.an_agent_backend_owns_this_profile_s_mode") : undefined;
  return {
    id: `session.${s.sessionId}`,
    title: s.sessionId,
    subtitle: `${owner} · ${sessionKind(s)}`,
    status: sessionStatus(s),
    meta: [
      t("presentation.browser_page.tabs_open", { count: s.tabIds.length }),
      t("presentation.browser_page.max_tabs_per_session", { max: hub.limits?.maxTabs ?? s.tabIds.length }),
      t("presentation.browser_page.last_used_ago", { ago: agoBare(Math.max(0, st.now - s.lastUsedMs)) }),
      ...(s.viewers > 0 ? [t("presentation.browser_page.being_watched", { count: s.viewers })] : []),
    ],
    actions: [
      { label: s.headless === false ? t("presentation.browser_page.show_the_window") : t("presentation.browser_page.open_the_viewer"), icon: "eye", action: "browser.viewer.open", target: s.sessionId, primary: true, group: "view", ...(viewerOff !== undefined ? { disabledReason: viewerOff } : {}) },
      { label: toHeadless === undefined ? t("presentation.browser_page.restart_in_the_other_mode") : toHeadless ? t("presentation.browser_page.restart_headless") : t("presentation.browser_page.restart_headed"), icon: "debug-restart", action: "browser.session.restart", target: s.sessionId, group: "restart", ...(restartOff !== undefined ? { disabledReason: restartOff } : {}) },
      { label: t("presentation.browser_page.close_the_session"), icon: "close", action: "browser.session.close", target: s.sessionId, danger: true, group: "danger" },
    ],
  };
}

function tabsGrid(hub: BrowserHub): Block {
  const rows: GridRow[] = hub.sessions.flatMap((s) => s.tabIds.map((tab): GridRow => ({
    id: `tab.${s.sessionId}.${tab}`,
    cells: [{ text: s.sessionId, strong: true }, { text: tab }, { text: tab === s.activeTabId ? t("presentation.browser_page.the_agent_s_current_tab") : "" }],
    actions: [{ label: t("presentation.browser_page.close_the_tab"), icon: "close", action: "browser.session.closeTab", target: `${s.sessionId}:${tab}`, danger: true, ...(s.tabIds.length < 2 ? { disabledReason: t("presentation.browser_page.a_session_keeps_at_least_one_tab") } : {}) }],
  })));
  return { t: "grid", label: t("presentation.browser_page.tabs"), head: [t("presentation.browser_page.session"), t("presentation.browser_page.tab"), t("common.state")], rows, pagination: false, compact: true };
}

function sessions(st: UiState, hub: BrowserHub | undefined): Block[] {
  if (!hub) return unavailable(st);
  const blocks: Block[] = [{ t: "text", small: true, text: t("presentation.browser_page.a_session_is_one_browser_an_agent_or_a_provider_has_open_watching_it_never_changes_whether_it_has_a_window") }];
  blocks.push({ t: "list", label: t("presentation.browser_page.sessions"), items: hub.sessions.map((s) => sessionItem(s, hub, st)), layout: "rows", actionLayout: "card", empty: { title: t("presentation.browser_page.no_session_is_open"), text: t("presentation.browser_page.a_session_appears_here_while_an_agent_has_a_browser_open") } });
  if (hub.sessions.some((s) => s.tabIds.length > 0)) blocks.push(tabsGrid(hub));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ settings

function settings(st: UiState, hub: BrowserHub | undefined): Block[] {
  if (!hub) return unavailable(st);
  const engine = toolEngine(hub);
  const blocks: Block[] = [];
  blocks.push({ t: "facts", items: [
    { k: t("presentation.browser_page.browser_engine"), v: engine === "camoufox" ? t("presentation.browser_page.camoufox") : engine === undefined ? t("common.not_reported") : t("presentation.browser_page.another_engine_not_camoufox") },
    { k: t("presentation.browser_page.private_sessions_start"), v: hub.status?.privateHeadless === undefined ? t("common.not_reported") : modeWord(hub.status.privateHeadless) },
    { k: t("presentation.browser_page.sessions_at_once"), v: hub.limits ? String(hub.limits.maxSessions) : t("common.not_reported") },
    { k: t("presentation.browser_page.sessions_of_one_caller"), v: hub.limits ? String(hub.limits.maxPerOwner) : t("common.not_reported") },
    { k: t("presentation.browser_page.tabs_in_a_session"), v: hub.limits ? String(hub.limits.maxTabs) : t("common.not_reported") },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.browser_page.the_limits_are_fixed_by_the_gateway_a_browser_tool_may_ask_for_the_other_mode_only_on_a_profile_that_allows_it") });
  blocks.push({ t: "buttons", label: t("presentation.browser_page.browser_settings"), items: [
    { label: t("presentation.browser_page.use_camoufox"), icon: "check", action: "browser.useCamoufox", ...(engine === "camoufox" ? { disabledReason: t("presentation.browser_page.the_browser_tools_already_use_camoufox") } : { primary: true }) },
    { label: t("presentation.browser_page.set_the_mode_of_private_sessions"), icon: "window", action: "browser.setPrivateMode" },
    { label: t("presentation.browser_page.open_runtimes_assets"), icon: "cloud-download", route: "runtimes" },
  ] });
  return blocks;
}

function unavailable(st: UiState): Block[] {
  if (!attached(st.snapshot)) return [{ t: "banner", tone: "neutral", icon: "debug-disconnect", title: t("presentation.copy.not_tested_in_this_window"), text: t("presentation.selectors.the_gateway_is_not_attached_so") }];
  return [{ t: "banner", tone: "neutral", icon: st.browserHubError ? "warning" : "sync", title: st.browserHubError ? t("presentation.browser_page.the_browser_hub_is_unavailable") : t("common.checking"), ...(st.browserHubError ? { text: plain(st.browserHubError, 240) } : {}) }];
}

export function browserBlocks(st: UiState, tab: BrowserTab = "overview"): Block[] {
  const hub = st.browserHub;
  const body = tab === "profiles" ? profiles(st, hub) : tab === "sessions" ? sessions(st, hub) : tab === "settings" ? settings(st, hub) : overview(st, hub);
  return [tabs(tab, hub), ...body];
}
