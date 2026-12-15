// What happens when the person manages browser profiles, sessions and settings from the Browser hub. Free of `vscode` so the rules
// are testable. Every question goes through the dialog helpers (the Control Center page when the page asked, otherwise the editor's
// own), the gateway is called only after an explicit answer, and anything that deletes browser data or ends a running session asks
// first with a destructive button that says what is lost. A text that came from the gateway is neutralised before it is shown. A
// managed agent's profile is never offered to any of these: the browser tools cannot use it and neither can this page.
import { t } from "../i18n.js";
import { grantRef, isCamoufoxSession, PROFILE_ID, SESSION_ID, TAB_ID, toolProfiles, type ProfileRow, type SessionRow } from "./browser-hub.js";
import type { UiState } from "./models.js";
import { shown } from "./oauth-consent.js";
import type { Choice } from "./operations-flow.js";

export interface BrowserHubUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A yes/no question with Cancel as the default; `button` names the confirming answer. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  input(opts: { title: string; prompt: string; value?: string; validate(v: string): string | undefined }): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
}

export interface BrowserHubDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: BrowserHubUi;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches the hub facts again so a decision is made on current ones. */
  refresh(): Promise<void>;
  /** Callers the editor has seen (recent tool calls, open sessions): offered when a profile is shared with one. */
  principals(): { id: string; label: string }[];
  /** The extension's own settings, user level. */
  setting<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
  /** Opens (or reveals) the viewer tab of a session. */
  openViewer(sessionId: string): Promise<void>;
}

const reasonOf = (e: unknown): string => shown(e instanceof Error ? e.message : t("ui.managed_flow.the_request_failed"), 240);
const MAX_LABEL = 80;
const MAX_PRINCIPAL = 120;

/** What a label of a new profile must look like; `undefined` when it is fine. */
export function validateLabel(v: string): string | undefined {
  const s = v.trim();
  if (s === "") return t("ui.browser_hub_flow.a_profile_needs_a_name");
  if (s.length > MAX_LABEL) return t("ui.browser_hub_flow.a_name_has_at_most_characters", { max: MAX_LABEL });
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(s) ? t("ui.browser_hub_flow.a_name_has_no_control_characters") : undefined;
}

/** What a caller id typed by hand must look like. */
export function validatePrincipal(v: string): string | undefined {
  const s = v.trim();
  if (s === "") return t("ui.browser_hub_flow.name_the_caller");
  if (s.length > MAX_PRINCIPAL) return t("ui.browser_hub_flow.a_caller_id_has_at_most_characters", { max: MAX_PRINCIPAL });
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(s) ? t("ui.browser_hub_flow.a_caller_id_has_no_control_characters") : undefined;
}

const modeWord = (headless: boolean): string => (headless ? t("presentation.browser_page.headless") : t("presentation.browser_page.headed"));

/** Sends one gateway request; a refusal is shown as what the gateway said and nothing else changes. Returns the answer, or `undefined` after a refusal. */
async function call(d: BrowserHubDeps, method: string, payload: Record<string, unknown>, failure: string): Promise<Record<string, unknown> | undefined> {
  try {
    const out = await d.gateway(method, payload);
    await d.refresh();
    return out;
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
    await d.refresh().catch(() => undefined);
    return undefined;
  }
}

const labelOf = (p: ProfileRow): string => shown(p.label, 60);

/** The tool profile a command is about: the one the page named, or (from the Command Palette) the person's pick. `undefined` after saying why. */
async function profileOf(d: BrowserHubDeps, id: string | undefined, title: string): Promise<ProfileRow | undefined> {
  await d.refresh().catch(() => undefined);
  const hub = d.state().browserHub;
  if (!hub) { d.ui.warn(t("ui.browser_hub_flow.the_browser_profiles_could_not_be_read")); return undefined; }
  if (id !== undefined) {
    const known = PROFILE_ID.test(id) ? toolProfiles(hub).find((p) => p.profileId === id) : undefined;
    if (!known) d.ui.warn(t("ui.browser_hub_flow.that_profile_no_longer_exists_or_is_not_one_you_manage"));
    return known;
  }
  const list = toolProfiles(hub);
  if (list.length === 0) { d.ui.info(t("ui.browser_hub_flow.there_is_no_browser_profile_yet_create_one_first")); return undefined; }
  return d.ui.choose<ProfileRow>(title, t("ui.browser_hub_flow.choose_a_browser_profile"), list.map((p) => ({ label: labelOf(p), description: modeWord(p.headless), value: p })));
}

async function sessionOf(d: BrowserHubDeps, id: string | undefined, title: string, fits: (s: SessionRow) => boolean = () => true): Promise<SessionRow | undefined> {
  await d.refresh().catch(() => undefined);
  const hub = d.state().browserHub;
  if (!hub) { d.ui.warn(t("ui.browser_hub_flow.the_browser_sessions_could_not_be_read")); return undefined; }
  if (id !== undefined) {
    const known = SESSION_ID.test(id) ? hub.sessions.find((s) => s.sessionId === id) : undefined;
    if (!known) d.ui.warn(t("ui.browser_hub_flow.that_session_has_already_ended"));
    return known;
  }
  const list = hub.sessions.filter(fits);
  if (list.length === 0) { d.ui.info(t("ui.browser_hub_flow.no_browser_session_is_open")); return undefined; }
  return d.ui.choose<SessionRow>(title, t("ui.browser_hub_flow.choose_a_browser_session"), list.map((s) => ({ label: s.sessionId, ...(s.headless === null ? {} : { description: modeWord(s.headless) }), detail: shown(s.owner, 80), value: s })));
}

/** A new tool profile: a name and the mode it starts in. Nothing is created until both are answered. */
export async function createProfile(d: BrowserHubDeps): Promise<void> {
  const label = await d.ui.input({ title: t("ui.browser_hub_flow.create_a_browser_profile"), prompt: t("ui.browser_hub_flow.a_name_for_the_profile"), validate: validateLabel });
  if (label === undefined) return;
  const headless = await d.ui.choose<boolean>(t("ui.browser_hub_flow.how_should_the_profile_start"), t("ui.browser_hub_flow.you_can_change_this_later"), [
    { label: t("presentation.browser_page.headless"), description: t("ui.browser_hub_flow.no_window_and_the_default_for_tools"), value: true },
    { label: t("presentation.browser_page.headed"), description: t("ui.browser_hub_flow.a_window_you_can_see_and_use"), value: false },
  ]);
  if (headless === undefined) return;
  const out = await call(d, "profiles.create", { label: label.trim(), headless }, t("ui.browser_hub_flow.the_profile_was_not_created"));
  if (out) d.ui.info(t("ui.browser_hub_flow.created_the_profile_grant_a_caller_access_so_the_browser_tools_can_use_it", { label: shown(label.trim(), 60) }));
}

/** Deleting a profile deletes its cookies and sign-ins: it names that and the sessions it ends, and asks first. */
export async function deleteProfile(d: BrowserHubDeps, id: string | undefined): Promise<void> {
  const p = await profileOf(d, id, t("ui.browser_hub_flow.delete_a_browser_profile"));
  if (!p) return;
  const live = p.liveSessions.length;
  const detail = live > 0 ? t("ui.browser_hub_flow.it_deletes_the_cookies_and_sign_ins_and_closes_open_sessions", { count: live }) : t("ui.browser_hub_flow.it_deletes_the_cookies_and_sign_ins_saved_in_it_this_cannot_be_undone");
  if (!(await d.ui.confirm(t("ui.browser_hub_flow.delete_the_profile", { label: labelOf(p) }), detail, t("ui.browser_hub_flow.delete_profile")))) return;
  const out = await call(d, "profiles.delete", { profileId: p.profileId, confirm: true }, t("ui.browser_hub_flow.the_profile_was_not_deleted"));
  if (out) d.ui.info(t("ui.browser_hub_flow.deleted_the_profile", { label: labelOf(p) }));
}

/** The mode a profile starts in. With sessions open the person chooses between "next launch" and a restart that closes them. */
export async function setProfileMode(d: BrowserHubDeps, id: string | undefined): Promise<void> {
  const p = await profileOf(d, id, t("ui.browser_hub_flow.change_the_mode_of_a_browser_profile"));
  if (!p) return;
  const headless = await d.ui.choose<boolean>(t("ui.browser_hub_flow.how_should_the_profile_start_2", { label: labelOf(p) }), t("ui.browser_hub_flow.it_is_headless_now", { mode: modeWord(p.headless) }), [
    { label: t("presentation.browser_page.headless"), description: p.headless ? t("ui.browser_hub_flow.current") : t("ui.browser_hub_flow.no_window"), value: true },
    { label: t("presentation.browser_page.headed"), description: p.headless ? t("ui.browser_hub_flow.a_window") : t("ui.browser_hub_flow.current"), value: false },
  ]);
  if (headless === undefined || headless === p.headless) return;
  let restart = false;
  if (p.liveSessions.length > 0) {
    const now = await d.ui.choose<boolean>(t("ui.browser_hub_flow.the_profile_is_open", { label: labelOf(p) }), t("ui.browser_hub_flow.a_running_browser_keeps_its_mode"), [
      { label: t("ui.browser_hub_flow.apply_on_the_next_launch"), description: t("ui.browser_hub_flow.open_sessions_are_not_touched"), value: false },
      { label: t("ui.browser_hub_flow.restart_the_sessions_now"), description: t("ui.browser_hub_flow.pages_and_unsaved_state_in_them_are_lost"), value: true },
    ]);
    if (now === undefined) return;
    restart = now;
    if (restart && !(await d.ui.confirm(t("ui.browser_hub_flow.close_sessions_to_apply_the_mode", { count: p.liveSessions.length }), t("ui.browser_hub_flow.the_pages_forms_and_unsaved_state_open_in_them_are_lost_the_agent_has_to_open_the_browser_again"), t("ui.browser_hub_flow.close_and_apply")))) return;
  }
  const out = await call(d, "profiles.setMode", { profileId: p.profileId, headless, restart }, t("ui.browser_hub_flow.the_mode_was_not_changed"));
  if (out) d.ui.info(restart ? t("ui.browser_hub_flow.the_profile_starts_in_mode_the_sessions_were_closed", { label: labelOf(p), mode: modeWord(headless) }) : t("ui.browser_hub_flow.the_profile_starts_in_mode_from_the_next_launch", { label: labelOf(p), mode: modeWord(headless) }));
}

/** Lets a caller use a profile with the browser tools: one picked from the callers the editor knows, or typed by hand. */
export async function grantProfile(d: BrowserHubDeps, id: string | undefined): Promise<void> {
  const p = await profileOf(d, id, t("ui.browser_hub_flow.give_a_caller_access_to_a_profile"));
  if (!p) return;
  const known = d.principals().filter((x) => !p.grants.includes(x.id));
  const typed = Symbol("typed");
  const pick = await d.ui.choose<string | symbol>(t("ui.browser_hub_flow.who_may_use_the_profile", { label: labelOf(p) }), t("ui.browser_hub_flow.a_caller_can_open_the_profile_with_the_browser_tools"), [
    ...known.map((k): Choice<string | symbol> => ({ label: shown(k.label, 80), description: shown(k.id, 80), value: k.id })),
    { label: t("ui.browser_hub_flow.type_a_caller_id"), value: typed },
  ]);
  if (pick === undefined) return;
  const principal = pick === typed ? await d.ui.input({ title: t("ui.browser_hub_flow.give_a_caller_access"), prompt: t("ui.browser_hub_flow.the_id_the_caller_shows_in_activity"), validate: validatePrincipal }) : (pick as string);
  if (principal === undefined) return;
  const who = principal.trim();
  if (p.grants.includes(who)) { d.ui.info(t("ui.browser_hub_flow.that_caller_already_has_access")); return; }
  const out = await call(d, "profiles.grant", { profileId: p.profileId, principal: who }, t("ui.browser_hub_flow.access_was_not_granted"));
  if (out) d.ui.info(t("ui.browser_hub_flow.the_caller_may_now_open_the_profile", { label: labelOf(p) }));
}

/** Takes a caller's access away. Its open sessions on the profile are closed, so it asks first and says how many. */
export async function revokeProfile(d: BrowserHubDeps, target: string | undefined): Promise<void> {
  await d.refresh().catch(() => undefined);
  const hub = d.state().browserHub;
  if (!hub) { d.ui.warn(t("ui.browser_hub_flow.the_browser_profiles_could_not_be_read")); return; }
  let p: ProfileRow | undefined;
  let who: string | undefined;
  if (target !== undefined) {
    const i = target.indexOf(":");
    const profileId = i > 0 ? target.slice(0, i) : "";
    const ref = i > 0 ? target.slice(i + 1) : "";
    p = PROFILE_ID.test(profileId) ? toolProfiles(hub).find((x) => x.profileId === profileId) : undefined;
    who = p?.grants.find((g) => grantRef(g) === ref);
    if (!p || who === undefined) { d.ui.warn(t("ui.browser_hub_flow.that_access_no_longer_exists")); return; }
  } else {
    const rows = toolProfiles(hub).filter((x) => x.grants.length > 0);
    if (rows.length === 0) { d.ui.info(t("ui.browser_hub_flow.no_profile_is_shared_with_a_caller")); return; }
    const pick = await d.ui.choose<{ p: ProfileRow; who: string }>(t("ui.browser_hub_flow.take_access_away"), t("ui.browser_hub_flow.choose_a_caller"), rows.flatMap((x) => x.grants.map((g) => ({ label: shown(g, 80), description: labelOf(x), value: { p: x, who: g } }))));
    if (!pick) return;
    ({ p, who } = { p: pick.p, who: pick.who });
  }
  const open = hub.sessions.filter((s) => s.profileId === p.profileId && s.owner === who).length;
  const detail = open > 0 ? t("ui.browser_hub_flow.the_caller_can_no_longer_open_the_profile_and_its_sessions_are_closed", { count: open }) : t("ui.browser_hub_flow.the_caller_can_no_longer_open_the_profile");
  if (!(await d.ui.confirm(t("ui.browser_hub_flow.take_access_away_from", { who: shown(who, 60) }), detail, t("ui.browser_hub_flow.take_access_away")))) return;
  const out = await call(d, "profiles.revoke", { profileId: p.profileId, principal: who }, t("ui.browser_hub_flow.access_was_not_taken_away"));
  if (out) d.ui.info(t("ui.browser_hub_flow.access_was_taken_away"));
}

/** Ends one session on the person's request; whatever page state it holds is lost, which the confirmation says. */
export async function closeSession(d: BrowserHubDeps, id: string | undefined): Promise<void> {
  const s = await sessionOf(d, id, t("ui.browser_hub_flow.close_a_browser_session"));
  if (!s) return;
  if (!(await d.ui.confirm(t("ui.browser_hub_flow.close_the_session", { id: s.sessionId }), t("ui.browser_hub_flow.the_pages_forms_and_unsaved_state_open_in_it_are_lost"), t("ui.browser_hub_flow.close_session")))) return;
  const out = await call(d, "browser.session.close", { sessionId: s.sessionId }, t("ui.browser_hub_flow.the_session_was_not_closed"));
  if (out) d.ui.info(t("ui.browser_hub_flow.the_session_was_closed"));
}

/** Closes one tab of a session (never the last one: that is closing the session). `target` is `session:tab`. */
export async function closeTab(d: BrowserHubDeps, target: string | undefined): Promise<void> {
  await d.refresh().catch(() => undefined);
  const hub = d.state().browserHub;
  const i = target === undefined ? -1 : target.indexOf(":");
  const sessionId = target !== undefined && i > 0 ? target.slice(0, i) : "";
  const tabId = target !== undefined && i > 0 ? target.slice(i + 1) : "";
  const s = SESSION_ID.test(sessionId) && TAB_ID.test(tabId) ? hub?.sessions.find((x) => x.sessionId === sessionId) : undefined;
  if (!s || !s.tabIds.includes(tabId)) { d.ui.warn(t("ui.browser_hub_flow.that_tab_has_already_closed")); return; }
  if (s.tabIds.length < 2) { d.ui.warn(t("ui.browser_hub_flow.a_session_keeps_at_least_one_tab_close_the_session_instead")); return; }
  if (!(await d.ui.confirm(t("ui.browser_hub_flow.close_the_tab", { id: tabId }), t("ui.browser_hub_flow.the_page_and_its_unsaved_state_are_lost"), t("ui.browser_hub_flow.close_tab")))) return;
  const out = await call(d, "browser.session.close", { sessionId: s.sessionId, tabId }, t("ui.browser_hub_flow.the_tab_was_not_closed"));
  if (out) d.ui.info(t("ui.browser_hub_flow.the_tab_was_closed"));
}

/**
 * Starts a session again in the other mode. A running browser cannot change its mode, so this ends the sessions on the profile and
 * sets the mode they start in next; the agent opens the browser again. It says so, and that open pages are lost, before it acts.
 * A private session has no profile to start again on: closing it is the only recovery.
 */
export async function restartSession(d: BrowserHubDeps, id: string | undefined): Promise<void> {
  const s = await sessionOf(d, id, t("ui.browser_hub_flow.restart_a_session_in_the_other_mode"), (x) => x.profileId !== null && x.headless !== null);
  if (!s) return;
  if (s.profileId === null || s.headless === null) { d.ui.warn(t("ui.browser_hub_flow.a_private_session_has_no_profile_to_restart_on_close_it_and_open_another")); return; }
  const target = !s.headless;
  const same = (d.state().browserHub?.sessions ?? []).filter((x) => x.profileId === s.profileId).length;
  if (!(await d.ui.confirm(t("ui.browser_hub_flow.restart_in_mode", { mode: modeWord(target) }), t("ui.browser_hub_flow.the_browser_is_closed_and_the_profile_starts_in_the_other_mode_from_now_on_pages_forms_and_unsaved_state_in_sessions_are_lost", { count: same }), t("ui.browser_hub_flow.close_and_restart")))) return;
  const out = await call(d, "profiles.setMode", { profileId: s.profileId, headless: target, restart: true }, t("ui.browser_hub_flow.the_session_was_not_restarted"));
  if (out) d.ui.info(t("ui.browser_hub_flow.the_profile_starts_in_mode_the_sessions_were_closed", { label: shown(d.state().browserHub?.profiles.find((x) => x.profileId === s.profileId)?.label ?? s.profileId, 60), mode: modeWord(target) }));
}

/** Opens the viewer of a Camoufox session; a session of another engine has none. */
export async function openSessionViewer(d: BrowserHubDeps, id: string | undefined): Promise<void> {
  const s = await sessionOf(d, id, t("ui.browser_hub_flow.watch_a_browser_session"), isCamoufoxSession);
  if (!s) return;
  if (!isCamoufoxSession(s)) { d.ui.warn(t("ui.browser_hub_flow.only_camoufox_sessions_have_a_live_view")); return; }
  await d.openViewer(s.sessionId);
}

/** Selects Camoufox as the engine of the browser tools. */
export async function useCamoufox(d: BrowserHubDeps): Promise<void> {
  if (d.setting<string>("browser.backend") === "camoufox") { d.ui.info(t("ui.browser_hub_flow.the_browser_tools_already_use_camoufox")); return; }
  await d.update("browser.backend", "camoufox");
  d.ui.info(t("ui.browser_hub_flow.the_browser_tools_use_camoufox_from_now_on"));
}

/** The mode a private session starts in when the caller names none. A change applies to sessions opened afterwards. */
export async function setPrivateMode(d: BrowserHubDeps): Promise<void> {
  const current = d.setting<string>("browser.privateMode") === "headed" ? "headed" : "headless";
  const pick = await d.ui.choose<"headless" | "headed">(t("ui.browser_hub_flow.how_should_a_private_session_start"), t("ui.browser_hub_flow.sessions_that_are_open_keep_their_mode"), [
    { label: t("presentation.browser_page.headless"), description: current === "headless" ? t("ui.browser_hub_flow.current") : t("ui.browser_hub_flow.no_window_and_the_default_for_tools"), value: "headless" },
    { label: t("presentation.browser_page.headed"), description: current === "headed" ? t("ui.browser_hub_flow.current") : t("ui.browser_hub_flow.a_window_you_can_see_and_use"), value: "headed" },
  ]);
  if (pick === undefined || pick === current) return;
  await d.update("browser.privateMode", pick);
  d.ui.info(pick === "headless" ? t("ui.browser_hub_flow.private_sessions_start_without_a_window") : t("ui.browser_hub_flow.private_sessions_start_with_a_window"));
}
