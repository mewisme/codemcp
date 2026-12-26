// What the Browser hub says, as plain data derived from the gateway's owner methods (`profiles.list`, `browser.sessions`,
// `browser.status`) and the Camoufox program as the Asset Manager reports it. One engine runs every browser tool: Camoufox. The
// page never claims more than the gateway said: a fact that was not reported is shown as unknown, a missing program as missing,
// and no path, cookie, page address or page content is ever in a block. A managed agent's profile is listed apart and read-only:
// it is not one the browser tools can use. Every text that came from a caller or the gateway passes `plain`.
import { t } from "../../i18n.js";
import { toolProfiles, grantRef, type BrowserHub, type ProfileRow, type SessionRow } from "../browser-hub.js";
import type { UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, Item, PageHead, Row, Tone } from "./blocks.js";
import { agoBare, plain } from "./copy.js";
import { attached } from "./selectors.js";
import type { AssetFact } from "../../workspace/runtimes-facts.js";

export const BROWSER_TABS = ["overview", "profiles", "sessions", "settings"] as const;
export type BrowserTab = (typeof BROWSER_TABS)[number];
export const isBrowserTab = (v: unknown): v is BrowserTab => typeof v === "string" && (BROWSER_TABS as readonly string[]).includes(v);

const badge = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const modeWord = (headless: boolean | null): string => (headless === null ? t("common.unknown_2") : headless ? t("presentation.browser_page.headless") : t("presentation.browser_page.headed"));

export const tabLabel = (tab: BrowserTab): string => (tab === "overview" ? t("common.overview") : tab === "profiles" ? t("presentation.browser_page.profiles") : tab === "sessions" ? t("presentation.browser_page.sessions") : t("presentation.pages.settings"));
const tabs = (tab: BrowserTab, hub: BrowserHub | undefined): Block => ({
  t: "filters", tabs: true, label: t("presentation.browser_page.browser_sections"),
  items: BROWSER_TABS.map((id) => ({ label: tabLabel(id), action: "ui.browser.tab" as const, target: id, active: id === tab, ...(id === "profiles" && hub ? { count: hub.profiles.length } : id === "sessions" && hub ? { count: hub.sessions.length } : {}) })),
  // Create stays in the same place whether the list is empty or not.
  ...(tab === "profiles" && hub ? { actions: [{ label: t("presentation.browser_page.create_a_profile"), icon: "add", action: "browser.profile.create" as const, primary: true }] } : {}),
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

/** The right side of the title: Test, or why this platform has nothing to test. */
export function browserHead(st: UiState): PageHead | undefined {
  const hub = st.browserHub;
  if (!hub) return undefined;
  const a = hub.camoufox;
  if (a?.state === "unsupported") return { note: a.unsupportedReason ? plain(a.unsupportedReason, 200) : runtimeBadge(a).label };
  return { buttons: [{ label: t("presentation.browser_page.test_browser"), icon: "beaker", action: "browser.test", ...(usable(a) ? {} : { disabledReason: t("presentation.browser_page.install_camoufox_and_use_it_for_the_browser_tools_first") }) }] };
}

/** The one line that opens the Overview: whether the engine can run now, and where to fix it when it cannot. */
function engine(hub: BrowserHub): Block {
  const a = hub.camoufox;
  const b = runtimeBadge(a);
  const details: Button = { label: t("presentation.browser_page.runtime_details"), route: "runtimes", link: true };
  if (usable(a)) {
    const headless = hub.status?.privateHeadless;
    const text = [a?.active?.version ? plain(a.active.version, 40) : "", headless === undefined ? "" : headless ? t("presentation.browser_page.headless_by_default") : t("presentation.browser_page.headed_by_default")].filter(Boolean).join(" · ");
    return { t: "rows", label: t("presentation.browser_page.browser_engine"), items: [{ id: "engine", icon: a?.offline === true ? "warning" : "pass", title: t("presentation.browser_page.camoufox_is_ready"), ...(text ? { text } : {}), ...(a?.offline === true ? { status: b } : {}), button: details }] };
  }
  const why = a?.error ? plain(a.error.message, 200) : a?.unsupportedReason ? plain(a.unsupportedReason, 200) : undefined;
  const tone: Tone = a?.state === "failed" ? "error" : b.tone === "ok" ? "neutral" : b.tone;
  const installing = a?.state === "downloading" || a?.state === "resolving" || a?.state === "verifying" || a?.state === "extracting" || a?.state === "smokeTesting";
  return {
    t: "card", tone, icon: b.icon, title: t("presentation.browser_page.camoufox_state", { state: b.label }),
    text: why ?? (installing ? t("presentation.browser_page.the_browser_is_being_installed_progress_is_on_the_runtimes_page") : t("presentation.browser_page.install_it_in_runtimes_assets_browser_tools_cannot_open_a_page_without_it")),
    ...(a?.state === "unsupported" ? { link: details } : { button: { label: t("presentation.browser_page.open_runtimes_assets"), icon: "cloud-download", route: "runtimes", primary: true } }),
  };
}

const noSessions = (): Block => ({
  t: "card", tone: "neutral", icon: "window", title: t("presentation.browser_page.no_active_sessions"), text: t("presentation.browser_page.sessions_appear_here_when_a_client_opens_a_browser"),
  buttons: [{ label: t("presentation.browser_page.view_profiles"), action: "ui.browser.tab", target: "profiles", link: true }],
});

function sessionRow(s: SessionRow, hub: BrowserHub): Row {
  const label = hub.profiles.find((p) => p.profileId === s.profileId)?.label;
  return {
    id: `open.${s.sessionId}`,
    icon: "window",
    title: label === undefined ? sessionKind(s) : plain(label, 80),
    text: [s.sessionId, plain(s.owner, 60), t("presentation.browser_page.tabs_open", { count: s.tabIds.length }), ...(s.viewers > 0 ? [t("presentation.browser_page.being_watched", { count: s.viewers })] : [])].join(" · "),
    ...(s.controlled || s.status === "closing" ? { status: sessionStatus(s) } : {}),
    button: viewerButton(s),
  };
}

function overview(st: UiState, hub: BrowserHub | undefined): Block[] {
  if (!hub) return unavailable(st);
  const mine = toolProfiles(hub).length;
  const managed = hub.profiles.length - mine;
  const privateMode = hub.status?.privateHeadless;
  const agentMode = hub.status?.agentHeadless;
  const blocks: Block[] = [engine(hub)];
  blocks.push({ t: "heading", level: 2, text: t("presentation.browser_page.sessions"), ...(hub.sessions.length > 0 ? { link: { label: t("presentation.pages.close_all_sessions"), icon: "close-all", action: "browser.closeAll", danger: true, link: true } } : {}) });
  blocks.push(hub.sessions.length === 0 ? noSessions() : { t: "rows", label: t("presentation.browser_page.sessions"), items: hub.sessions.map((s) => sessionRow(s, hub)) });
  blocks.push({ t: "heading", level: 2, text: t("presentation.browser_page.browser_behavior") });
  blocks.push({ t: "rows", label: t("presentation.browser_page.browser_behavior"), items: [
    {
      id: "behavior.private", icon: "lock", title: t("presentation.browser_page.private_sessions"),
      ...(privateMode === undefined ? {} : { text: privateMode ? t("presentation.browser_page.start_without_a_visible_window") : t("presentation.browser_page.start_with_a_visible_window") }),
      aside: privateMode === undefined ? t("common.not_reported") : modeWord(privateMode),
      go: { label: t("presentation.browser_page.private_sessions"), action: "ui.browser.tab", target: "settings" },
    },
    {
      id: "behavior.backends", icon: "account", title: t("presentation.browser_page.agent_backends"), text: t("presentation.browser_page.manage_browser_sign_in_and_account_access"),
      aside: agentMode === undefined ? t("common.not_reported") : modeWord(agentMode),
      go: { label: t("presentation.browser_page.open_agent_backends"), route: "backends" },
    },
  ] });
  blocks.push({ t: "heading", level: 2, text: t("presentation.browser_page.resources") });
  blocks.push({ t: "rows", label: t("presentation.browser_page.resources"), items: [{
    id: "resource.profiles", icon: "package", title: t("presentation.browser_page.profiles"),
    text: [mine === 0 ? t("presentation.browser_page.no_saved_profiles") : t("presentation.browser_page.saved_profiles", { count: mine }), ...(managed > 0 ? [t("presentation.browser_page.for_agent_backends", { count: managed })] : [])].join(" · "),
    go: { label: t("presentation.browser_page.view_profiles"), action: "ui.browser.tab", target: "profiles" },
  }] });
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
function accessRows(profiles: readonly ProfileRow[]): Block {
  const rows = profiles.flatMap((p) => p.grants.map((g): Row => ({
    id: `grant.${p.profileId}.${grantRef(g)}`,
    title: plain(p.label, 60),
    text: plain(g, 80),
    button: { label: t("presentation.browser_page.take_access_away"), icon: "close", action: "browser.profile.revoke", target: `${p.profileId}:${grantRef(g)}`, danger: true },
  })));
  return { t: "rows", label: t("presentation.browser_page.who_may_use_which_profile"), items: rows, empty: { title: t("presentation.browser_page.no_caller_has_access_to_a_profile"), text: t("presentation.browser_page.give_a_caller_access_so_the_browser_tools_can_open_a_profile") } };
}

function managedProfileRow(p: ProfileRow): Row {
  return {
    id: `managed.${p.profileId}`,
    icon: "server-environment",
    title: plain(p.label, 80),
    text: [t("presentation.browser_page.starts_mode", { mode: noWindow(p) }), t("presentation.browser_page.it_belongs_to_an_agent_backend_and_the_browser_tools_cannot_use_it")].join(" · "),
    status: p.liveSessions.length > 0 ? badge(t("presentation.browser_page.in_use_by_sessions", { count: p.liveSessions.length }), "ok", "sync") : badge(t("presentation.browser_page.not_in_use"), "neutral", "circle-outline"),
  };
}

function profiles(st: UiState, hub: BrowserHub | undefined): Block[] {
  if (!hub) return unavailable(st);
  const mine = toolProfiles(hub);
  const managed = hub.profiles.filter((p) => p.kind === "managed-agent");
  const blocks: Block[] = [
    { t: "text", small: true, text: t("presentation.browser_page.a_profile_keeps_cookies_and_sign_ins_between_sessions_a_tool_may_open_it_only_after_you_give_it_access") },
    { t: "list", label: t("presentation.browser_page.profiles"), items: mine.map((p) => profileItem(p, st)), layout: "rows", actionLayout: "card", empty: { title: t("presentation.browser_page.no_profile_yet"), text: t("presentation.browser_page.without_one_every_browser_session_starts_private_and_leaves_nothing_behind") } },
  ];
  if (mine.length > 0) blocks.push({ t: "heading", text: t("presentation.browser_page.who_may_use_which_profile"), level: 2 }, accessRows(mine));
  if (managed.length > 0) {
    blocks.push({ t: "heading", text: t("presentation.browser_page.profiles_of_agent_backends"), level: 2 });
    blocks.push({ t: "rows", label: t("presentation.browser_page.profiles_of_agent_backends"), items: managed.map(managedProfileRow) });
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

const viewerButton = (s: SessionRow): Button => ({
  label: s.headless === false ? t("presentation.browser_page.show_the_window") : t("presentation.browser_page.open_the_viewer"), icon: "eye", action: "browser.viewer.open", target: s.sessionId,
  ...(s.status === "closing" ? { disabledReason: t("presentation.browser_page.the_session_is_closing") } : {}),
});

function sessionItem(s: SessionRow, hub: BrowserHub, st: UiState): Item {
  const owner = plain(s.owner, 60);
  /** The mode a restart would start in: the other one. */
  const toHeadless = s.headless === null ? undefined : !s.headless;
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
      { ...viewerButton(s), group: "view" },
      { label: toHeadless === undefined ? t("presentation.browser_page.restart_in_the_other_mode") : toHeadless ? t("presentation.browser_page.restart_headless") : t("presentation.browser_page.restart_headed"), icon: "debug-restart", action: "browser.session.restart", target: s.sessionId, group: "restart", ...(restartOff !== undefined ? { disabledReason: restartOff } : {}) },
      { label: t("presentation.browser_page.close_the_session"), icon: "close", action: "browser.session.close", target: s.sessionId, danger: true, group: "danger" },
    ],
  };
}

function tabRows(hub: BrowserHub): Block {
  const rows = hub.sessions.flatMap((s) => s.tabIds.map((tab): Row => ({
    id: `tab.${s.sessionId}.${tab}`,
    title: tab,
    text: [s.sessionId, ...(tab === s.activeTabId ? [t("presentation.browser_page.the_agent_s_current_tab")] : [])].join(" · "),
    button: { label: t("presentation.browser_page.close_the_tab"), icon: "close", action: "browser.session.closeTab", target: `${s.sessionId}:${tab}`, danger: true, ...(s.tabIds.length < 2 ? { disabledReason: t("presentation.browser_page.a_session_keeps_at_least_one_tab") } : {}) },
  })));
  return { t: "rows", label: t("presentation.browser_page.tabs"), items: rows };
}

function sessions(st: UiState, hub: BrowserHub | undefined): Block[] {
  if (!hub) return unavailable(st);
  if (hub.sessions.length === 0) return [noSessions()];
  const blocks: Block[] = [{ t: "text", small: true, text: t("presentation.browser_page.a_session_is_one_browser_an_agent_or_a_provider_has_open_watching_it_never_changes_whether_it_has_a_window") }];
  blocks.push({ t: "list", label: t("presentation.browser_page.sessions"), items: hub.sessions.map((s) => sessionItem(s, hub, st)), layout: "rows", actionLayout: "card" });
  if (hub.sessions.some((s) => s.tabIds.length > 0)) blocks.push({ t: "heading", text: t("presentation.browser_page.tabs"), level: 2 }, tabRows(hub));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ settings

function settings(st: UiState, hub: BrowserHub | undefined, forms: Forms): Block[] {
  if (!hub) return unavailable(st);
  const blocks: Block[] = [];
  const form = forms.get("settings.camoufox");
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "facts", items: [
    { k: t("presentation.browser_page.sessions_at_once"), v: hub.limits ? String(hub.limits.maxSessions) : t("common.not_reported") },
    { k: t("presentation.browser_page.sessions_of_one_caller"), v: hub.limits ? String(hub.limits.maxPerOwner) : t("common.not_reported") },
    { k: t("presentation.browser_page.tabs_in_a_session"), v: hub.limits ? String(hub.limits.maxTabs) : t("common.not_reported") },
  ] });
  blocks.push({ t: "text", small: true, text: t("presentation.browser_page.the_limits_are_fixed_by_the_gateway_a_browser_tool_may_ask_for_the_other_mode_only_on_a_profile_that_allows_it") });
  blocks.push({ t: "buttons", label: t("presentation.browser_page.browser_program"), items: [{ label: t("presentation.browser_page.open_runtimes_assets"), icon: "cloud-download", route: "runtimes" }] });
  return blocks;
}

function unavailable(st: UiState): Block[] {
  if (!attached(st.snapshot)) return [{ t: "banner", tone: "neutral", icon: "debug-disconnect", title: t("presentation.copy.not_tested_in_this_window"), text: t("presentation.selectors.the_gateway_is_not_attached_so") }];
  return [{ t: "banner", tone: "neutral", icon: st.browserHubError ? "warning" : "sync", title: st.browserHubError ? t("presentation.browser_page.the_browser_hub_is_unavailable") : t("common.checking"), ...(st.browserHubError ? { text: plain(st.browserHubError, 240) } : {}) }];
}

export function browserBlocks(st: UiState, tab: BrowserTab = "overview", forms: Forms = new Map()): Block[] {
  const hub = st.browserHub;
  const body = tab === "profiles" ? profiles(st, hub) : tab === "sessions" ? sessions(st, hub) : tab === "settings" ? settings(st, hub, forms) : overview(st, hub);
  return [tabs(tab, hub), ...body];
}
