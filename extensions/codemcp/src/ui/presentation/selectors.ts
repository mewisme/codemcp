// One place that turns real state into short, honest summaries. The native sidebar and the Control Center both read these, so
// they cannot disagree. Nothing here is assumed healthy: a missing answer is "unknown", and cached facts are dropped as soon as
// the gateway is no longer attached.
import { t } from "../../i18n.js";
import type { AgentRow, BrowserStatus, Health, OperationView, PolicyFacts, AccountRow, UiState } from "../models.js";
import { cloudflareNamedHealth, cloudflareQuickHealth, nativeHealth, openaiHealth, redactReport } from "../models.js";
import { computeOverall, type Snapshot } from "../status.js";
import type { Button } from "./actions.js";
import type { Tone } from "./blocks.js";
import { ago, ingressLabel, kindLabel, modeFallbacks, modeWord, plain, providerName, span, stateLabel } from "./copy.js";


export interface Summary {
  /** Stable across refreshes (tree selection and focus depend on it). */
  id: string;
  title: string;
  /** A few words, never more than ~40 characters. */
  status: string;
  /** One sentence for a tooltip or a detail page. */
  detail?: string;
  tone: Tone;
  health: Health;
  /** Codicon id. */
  icon: string;
  /** The first button is the primary next step. */
  actions: Button[];
}

/** Text that came from outside this module (a failure reason, a provider message): flat, bounded, and without paths, URL queries or token-like strings. */
const safe = (text: string, max: number): string => plain(redactReport(text), max);
export const attached = (s: Snapshot): boolean => s.companion.state === "connected" && s.link.state === "attached";

// ------------------------------------------------------------------------------------------------ workspace and gateway

export function workspaceName(s: Snapshot): string {
  const c = s.coordination;
  return plain(c.windows.find((w) => w.windowId === c.youId)?.label ?? t("ui.activate.no_folder"), 40);
}

export function workspaceSummary(s: Snapshot): Summary {
  const c = s.coordination;
  const title = workspaceName(s);
  const base = { id: "workspace", title };
  switch (c.state) {
    case "blocked":
      return { ...base, status: t("presentation.connections_page.needs_attention"), detail: t("presentation.selectors.the_active_workspace_is_blocked_a", { value: c.blockedReason ?? t("common.unknown") }), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.reconcile"), icon: "debug-restart", action: "workspace.reconcile", primary: true }] };
    case "transferring":
      return { ...base, status: t("presentation.selectors.handing_off"), detail: t("presentation.selectors.the_active_workspace_is_moving_to"), tone: "warn", health: "degraded", icon: "sync", actions: [] };
    case "active":
      return c.role === "holder"
        ? { ...base, status: t("presentation.selectors.active_in_this_window"), detail: t("presentation.selectors.mcp_tools_run_in_this_workspace"), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: t("presentation.selectors.deactivate"), icon: "circle-slash", action: "workspace.deactivate" }] }
        : { ...base, status: t("presentation.selectors.active_in_another_window"), detail: t("presentation.selectors.is_the_active_workspace_only_one_label", { value: plain(c.holderLabel ?? t("presentation.selectors.another_window"), 40) }), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: t("ui.activate.activate_here"), icon: "circle-large-filled", action: "workspace.activate", primary: true }] };
    case "none":
      return { ...base, status: t("presentation.pages.not_active"), detail: t("presentation.selectors.no_workspace_is_active_so_mcp"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: t("ui.activate.activate_here"), icon: "circle-large-filled", action: "workspace.activate", primary: true }] };
    default:
      return { ...base, status: attached(s) ? t("presentation.selectors.unable_to_verify") : t("common.connecting"), detail: t("presentation.selectors.this_window_has_not_heard_from"), tone: "warn", health: "degraded", icon: "sync", actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] };
  }
}

export function gatewaySummary(s: Snapshot): Summary {
  const base = { id: "gateway", title: t("presentation.selectors.mcp_gateway") };
  const diag: Button = { label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics", primary: true };
  const restart: Button = { label: t("common.restart_gateway"), icon: "debug-restart", action: "gateway.restart", danger: true };
  if (s.companion.state !== "connected") {
    const what = s.companion.state === "connecting" ? undefined : s.companion.reason;
    return s.companion.state === "connecting"
      ? { ...base, status: t("common.starting_2"), detail: t("presentation.selectors.waiting_for_the_workspace_side_of"), tone: "warn", health: "degraded", icon: "sync", actions: [] }
      : { ...base, status: t("common.unavailable"), detail: safe(t("presentation.selectors.the_workspace_side_is", { state: s.companion.state, detail: what ?? "" }), 200), tone: "error", health: "blocked", icon: "error", actions: [diag] };
  }
  switch (s.link.state) {
    case "attached": {
      const n = nativeHealth(s);
      return n.health === "connected"
        ? { ...base, status: t("common.ready"), detail: s.link.owner ? t("presentation.selectors.gateway_started_by_this_window", { gatewayVersion: s.link.gatewayVersion }) : t("presentation.selectors.gateway_gatewayversion", { gatewayVersion: s.link.gatewayVersion }), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: t("presentation.selectors.view_connection"), icon: "plug", route: "connections" }] }
        : { ...base, status: t("presentation.selectors.ready_limited"), detail: n.detail, tone: "warn", health: "degraded", icon: "warning", actions: [diag] };
    }
    case "connecting": return { ...base, status: t("common.starting_2"), detail: t("presentation.selectors.attaching_to_the_gateway"), tone: "warn", health: "degraded", icon: "sync", actions: [] };
    case "reconnecting": return { ...base, status: t("common.reconnecting"), detail: safe(t("presentation.selectors.attempt_attempt_reason", { attempt: s.link.attempt, reason: s.link.reason }), 200), tone: "warn", health: "degraded", icon: "sync", actions: [diag] };
    case "stopped": return { ...base, status: t("common.stopped"), detail: t("presentation.selectors.the_gateway_link_is_stopped"), tone: "neutral", health: "inactive", icon: "circle-slash", actions: [restart, { ...diag, primary: false }] };
    case "failed": return { ...base, status: t("common.unavailable"), detail: safe(s.link.reason, 200), tone: "error", health: "blocked", icon: "error", actions: [diag, restart] };
  }
}

// ------------------------------------------------------------------------------------------------ accounts and browser

const ORDER = ["chatgpt-web", "claude-web", "gemini-web"];

export function accountSummary(p: AccountRow, now: number): Summary {
  const name = providerName(p.id);
  const verifiedAt = typeof p.lastVerifiedAt === "number" && p.lastVerifiedAt > 0 ? p.lastVerifiedAt : undefined;
  const last = verifiedAt === undefined ? t("presentation.selectors.not_verified_yet") : t("presentation.selectors.verified", { verified: ago(now - verifiedAt) });
  // A verified state older than its lifetime is not verified any more, whatever the cached row says.
  const status = p.status === "connected_verified" && verifiedAt !== undefined && typeof p.ttlMs === "number" && now - verifiedAt > p.ttlMs ? "unknown_stale" : p.status;
  const login = (label = t("presentation.copy.sign_in"), primary = true): Button => ({ label, icon: "sign-in", action: "account.login", target: p.id, primary });
  const check = (primary: boolean): Button => ({ label: t("presentation.copy.check_sign_in"), icon: "verified", action: "account.verify", target: p.id, primary });
  const base = { id: `account.${p.id}`, title: name };
  switch (status) {
    case "connected_verified":
      return { ...base, status: t("common.connected"), detail: t("presentation.selectors.only_a_check_inside_your_own", { last }), tone: "ok", health: "connected", icon: "verified-filled", actions: [check(false)] };
    case "login_in_progress":
      return p.loginTabOpen === true
        ? { ...base, status: t("ui.panels.finish_signing_in_2"), detail: t("presentation.selectors.sign_in_in_the_browser_tab"), tone: "warn", health: "degraded", icon: "account", actions: [{ label: t("presentation.copy.done_signing_in"), icon: "check", action: "account.done", target: p.id, primary: true }] }
        : { ...base, status: t("presentation.selectors.sign_in_not_finished"), detail: t("presentation.selectors.the_sign_in_tab_was_closed"), tone: "warn", health: "degraded", icon: "account", actions: [login(t("presentation.selectors.sign_in_again"))] };
    case "verifying":
      return { ...base, status: t("presentation.selectors.checking_sign_in"), detail: t("presentation.selectors.a_check_is_running_no_second"), tone: "warn", health: "degraded", icon: "sync", actions: [] };
    case "unknown_stale":
      return { ...base, status: t("presentation.selectors.sign_in_needs_checking"), detail: t("presentation.selectors.check_again_before_relying_on_it", { last }), tone: "warn", health: "degraded", icon: "question", actions: [check(true), login(t("presentation.selectors.sign_in_again"), false)] };
    case "expired":
      return { ...base, status: t("presentation.selectors.signed_out"), detail: t("presentation.selectors.the_provider_no_longer_accepts_the"), tone: "error", health: "blocked", icon: "account", actions: [login(t("presentation.selectors.sign_in_again"))] };
    default:
      return { ...base, status: t("common.not_connected"), detail: t("presentation.selectors.you_have_not_signed_in_to"), tone: "neutral", health: "notConfigured", icon: "account", actions: [login()] };
  }
}

export function accountSummaries(st: UiState): Summary[] {
  const s = st.snapshot;
  if (!attached(s)) {
    return ORDER.map((id) => ({ id: `account.${id}`, title: providerName(id), status: t("presentation.selectors.gateway_unavailable"), detail: t("presentation.selectors.sign_in_states_come_from_the"), tone: "neutral" as Tone, health: "degraded" as Health, icon: "account", actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" as const }] }));
  }
  if (!st.accounts) {
    return ORDER.map((id) => ({ id: `account.${id}`, title: providerName(id), status: st.accountsError ? t("common.unavailable") : t("common.checking"), detail: st.accountsError ? safe(st.accountsError, 200) : t("presentation.selectors.waiting_for_the_gateway"), tone: (st.accountsError ? "warn" : "neutral") as Tone, health: "degraded" as Health, icon: "account", actions: [] }));
  }
  const known = [...st.accounts].sort((a, b) => (ORDER.indexOf(a.id) + 1 || 99) - (ORDER.indexOf(b.id) + 1 || 99));
  return known.map((p) => accountSummary(p, st.now));
}

export function browserSummary(st: UiState): Summary {
  const s = st.snapshot;
  const base = { id: "browser", title: t("common.browser") };
  const to: Button = { label: t("presentation.connections_page.configure"), icon: "settings-gear", route: "browser" };
  if (!attached(s)) return { ...base, status: t("presentation.copy.not_tested_in_this_window"), detail: t("presentation.selectors.the_gateway_is_not_attached_so"), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
  const b: BrowserStatus | undefined = st.browser;
  if (!b) return { ...base, status: t("presentation.copy.not_tested_in_this_window"), detail: st.accountsError ? safe(st.accountsError, 200) : t("presentation.selectors.waiting_for_the_gateway"), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
  const chosen = b.adapters.find((a) => a.adapter === (b.backend === "external" || b.backend === "camoufox" ? b.backend : "integrated"));
  const label = b.backend === "camoufox" ? t("presentation.browser_page.camoufox") : b.backend === "external" ? t("common.installed_browser") : t("common.integrated_browser");
  const reason = chosen?.reason ? safe(chosen.reason, 160) : undefined;
  switch (chosen?.state) {
    case "available": return { ...base, title: label, status: b.backend === "external" ? t("presentation.selectors.available_you_chose_it") : t("common.available"), ...(reason ? { detail: reason } : {}), tone: "ok", health: "connected", icon: "browser", actions: [to] };
    case "requires_user_action": return { ...base, title: label, status: t("presentation.copy.needs_your_action"), ...(reason ? { detail: reason } : {}), tone: "warn", health: "degraded", icon: "browser", actions: [{ ...to, primary: true }] };
    case "disabled": return { ...base, title: label, status: t("common.off"), ...(reason ? { detail: reason } : {}), tone: "neutral", health: "inactive", icon: "browser", actions: [to] };
    case undefined: return { ...base, title: label, status: t("presentation.copy.not_tested_in_this_window"), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
    default: return { ...base, title: label, status: t("common.unavailable"), detail: reason ?? t("presentation.selectors.this_editor_or_setup_cannot_provide"), tone: "warn", health: "unsupported", icon: "browser", actions: [{ ...to, primary: true }] };
  }
}

// ------------------------------------------------------------------------------------------------ chat tasks

export type AgentGroup = "needs" | "active" | "blocked" | "finished";
export function groupLabel(g: AgentGroup): string {
  switch (g) {
    case "needs": return t("presentation.selectors.needs_you");
    case "active": return t("presentation.selectors.in_progress");
    case "blocked": return t("presentation.selectors.blocked_or_failed");
    case "finished": return t("presentation.activity_page.finished");
  }
}

export interface AgentSummary extends Summary {
  agentId: string;
  provider: string;
  providerName: string;
  group: AgentGroup;
  /** Sanitized, truncated purpose of the task. */
  purpose: string;
  updated: string;
  mode?: string;
  attempt: number;
  parentId?: string;
  hasResult: boolean;
}

const QUIET = new Set(["queued", "starting", "working"]);

export function taskTitle(r: AgentRow): string {
  const p = typeof r.promptPreview === "string" ? plain(r.promptPreview, 4096) : "";
  return p === "" ? t("presentation.selectors.chat_task", { task: plain(r.agentId, 24) }) : p;
}

export function agentSummary(r: AgentRow, now: number): AgentSummary {
  const opened = r.chatMode !== undefined && r.chatMode !== null;
  const mode = r.chatMode ? (modeWord(r.chatMode) ?? plain(r.chatMode, 40)) : undefined;
  const ticket = typeof r.updatedAtUnixMs === "number" ? ago(now - r.updatedAtUnixMs) : "";
  const open: Button = { label: t("presentation.selectors.open_chat"), icon: "comment-discussion", action: "agent.openChat", target: r.agentId, primary: true };
  const paste: Button = { label: t("presentation.selectors.paste_reply"), icon: "arrow-down", action: "agent.pasteReply", target: r.agentId, primary: true };
  const view: Button = { label: t("presentation.selectors.view_result"), icon: "eye", action: "ui.agent.select", target: r.agentId };
  const cancel: Button = { label: t("common.cancel_task"), icon: "stop-circle", action: "agent.cancel", target: r.agentId, danger: true };
  const again: Button = { label: t("presentation.selectors.start_again"), icon: "debug-restart", action: "agent.revive", target: r.agentId };
  const pName = providerName(r.provider);
  const base = { id: `agent.${r.agentId}`, title: taskTitle(r), agentId: r.agentId, provider: r.provider, providerName: pName, purpose: taskTitle(r), updated: ticket, attempt: r.attempt ?? 1, hasResult: r.resultJson !== undefined && r.resultJson !== null, ...(mode ? { mode } : {}), ...(r.parentId ? { parentId: r.parentId } : {}) };
  const msg = r.statusMessage ? safe(r.statusMessage, 200) : undefined;
  switch (r.state) {
    case "awaiting_login":
      return { ...base, group: "needs", status: t("presentation.selectors.sign_in_to_first", { pName }), detail: msg ?? "The chat cannot open until you are signed in.", tone: "warn", health: "degraded", icon: "account", actions: [{ label: t("presentation.copy.sign_in"), icon: "sign-in", action: "account.login", target: r.provider, primary: true }, cancel] };
    case "needs_user_action":
      return opened
        ? { ...base, group: "needs", status: t("presentation.selectors.paste_the_reply_to_continue"), detail: t("presentation.selectors.send_the_prompt_in_the_chat"), tone: "warn", health: "degraded", icon: "account", actions: [paste, { label: t("presentation.selectors.copy_prompt"), icon: "copy", action: "agent.copyPrompt", target: r.agentId }, cancel] }
        : { ...base, group: "needs", status: t("presentation.selectors.waiting_for_your_action"), detail: t("presentation.selectors.open_the_private_chat_codemcp_then"), tone: "warn", health: "degraded", icon: "account", actions: [open, cancel] };
    case "idle": return { ...base, group: "finished", status: t("presentation.selectors.reply_received"), detail: t("presentation.selectors.the_reply_is_stored_as_untrusted"), tone: "ok", health: "inactive", icon: "pass", actions: [view, { ...paste, primary: false, label: t("presentation.selectors.paste_another_reply") }] };
    case "completed": return { ...base, group: "finished", status: t("common.completed"), detail: t("presentation.selectors.the_reply_is_stored_as_untrusted"), tone: "ok", health: "inactive", icon: "pass", actions: [view] };
    case "cancelled": return { ...base, group: "finished", status: t("common.cancelled"), tone: "neutral", health: "inactive", icon: "circle-slash", actions: [] };
    case "failed": return { ...base, group: "blocked", status: t("common.failed"), ...(msg || r.error ? { detail: safe(msg ?? r.error ?? "", 200) } : {}), tone: "error", health: "blocked", icon: "error", actions: r.resumable === true ? [again] : [] };
    case "interrupted": return { ...base, group: "blocked", status: t("ui.managed.interrupted"), ...(msg ? { detail: msg } : {}), tone: "error", health: "blocked", icon: "error", actions: r.resumable === true ? [again] : [] };
    case "uncertain": return { ...base, group: "blocked", status: t("common.outcome_unknown"), detail: msg ?? "CodeMCP cannot tell whether the last step happened. Nothing was marked complete.", tone: "error", health: "blocked", icon: "question", actions: r.resumable === true ? [again] : [] };
    case "provider_blocked": return { ...base, group: "blocked", status: t("presentation.selectors.unavailable_for_this_provider"), detail: t("presentation.selectors.the_provider_s_terms_do_not"), tone: "error", health: "blocked", icon: "shield", actions: [view] };
    default:
      return { ...base, group: "active", status: QUIET.has(r.state) ? (r.state === "queued" ? t("common.queued") : r.state === "starting" ? t("common.starting_2") : t("presentation.selectors.in_progress")) : plain(r.state, 30), ...(msg ? { detail: msg } : {}), tone: "neutral", health: "inactive", icon: "circle-filled", actions: [cancel] };
  }
}

const GROUP_RANK: Record<AgentGroup, number> = { needs: 0, active: 1, blocked: 2, finished: 3 };

export function agentSummaries(rows: AgentRow[], now: number): AgentSummary[] {
  return rows.map((r) => agentSummary(r, now)).map((s, i) => ({ s, i })).sort((a, b) => GROUP_RANK[a.s.group] - GROUP_RANK[b.s.group] || a.i - b.i).map((x) => x.s);
}

/** What the tasks view says when it has no list to show. */
export function agentsAvailability(st: UiState): { state: "unavailable" | "empty" | "list"; reason?: string } {
  if (!st.agents) return { state: "unavailable", reason: st.agentsError ? safe(st.agentsError, 200) : (attached(st.snapshot) ? t("presentation.pages.the_workspace_host_has_not_answered") : t("presentation.selectors.this_window_is_not_attached_to")) };
  return st.agents.length === 0 ? { state: "empty" } : { state: "list" };
}

// ------------------------------------------------------------------------------------------------ connections

/** The opt-in loopback endpoint: Off is a normal state; the connection can be copied only while it is on and published. */
export function localSummary(s: Snapshot, g: Summary = gatewaySummary(s)): Summary {
  const base = { id: "local", title: t("common.local_mcp") };
  if (!attached(s)) return { ...base, status: g.status, ...(g.detail ? { detail: g.detail } : {}), tone: g.tone, health: g.health, icon: "plug", actions: g.actions };
  const lh = s.localHttp;
  const actual = lh?.actual;
  const stale = lh?.stale === true ? ` ${t("presentation.selectors.last_known_the_gateway_did_not")}` : "";
  const turnOn: Button = { label: t("common.turn_on"), icon: "play", action: "localHttp.enable", primary: true };
  const turnOff: Button = { label: t("common.turn_off"), icon: "debug-stop", action: "localHttp.disable" };
  const copy = (reason: string | undefined): Button => ({ label: t("ui.activate.copy_connection"), icon: "link", action: "gateway.copyConnection", ...(reason !== undefined ? { disabledReason: reason } : { primary: true }) });
  if (actual?.enabled === true) {
    if (lh && !lh.enabled) return { ...base, status: t("presentation.selectors.turning_off"), detail: `${t("presentation.selectors.the_setting_is_off_the_gateway")}${stale}`, tone: "warn", health: "degraded", icon: "sync", actions: [copy(t("ui.local_http.turn_on_local_mcp_http_first"))] };
    return { ...base, status: t("presentation.selectors.on_this_machine_only"), detail: `${t("presentation.selectors.loopback_only_protected_by_a_random")}${stale}`, tone: "ok", health: "connected", icon: "pass-filled", actions: [copy(lh?.descriptorPresent === false ? t("presentation.selectors.the_gateway_has_not_published_its") : undefined), turnOff] };
  }
  if (lh?.enabled === true) {
    if (actual?.error) return { ...base, status: t("presentation.selectors.could_not_turn_on"), detail: safe(actual.error, 200), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics", primary: true }, turnOff] };
    return { ...base, status: t("presentation.selectors.turning_on"), detail: `${t("presentation.selectors.waiting_for_the_gateway_to_open")}${stale}`, tone: "warn", health: "degraded", icon: "sync", actions: [turnOff] };
  }
  return { ...base, status: t("common.off"), detail: `${t("presentation.selectors.no_listening_socket_and_no_token")}${stale}`, tone: "neutral", health: "inactive", icon: "circle-outline", actions: [turnOn, copy(t("ui.local_http.turn_on_local_mcp_http_first"))] };
}

export function connectionSummaries(s: Snapshot): Summary[] {
  const out: Summary[] = [];
  const g = gatewaySummary(s);
  out.push(localSummary(s, g));
  if (s.openai) {
    const o = s.openai;
    const h = openaiHealth(o);
    const s0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "openai", title: t("presentation.selectors.openai_secure_tunnel"), detail: safe(h.detail, 200) };
    if (!o.enabled && !(o.hasCredential && o.tunnelId)) out.push({ ...s0, status: t("presentation.connections_page.not_set_up"), tone: "neutral", health: "notConfigured", icon: "gear", actions: [{ label: t("presentation.selectors.set_id_and_api_key"), icon: "key", action: "openai.setCredential", primary: true }] });
    else if (!o.enabled) out.push({ ...s0, status: t("common.off"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: t("common.turn_on"), icon: "play", action: "openai.enable", primary: true }, { label: t("presentation.selectors.remove_api_key"), icon: "trash", action: "openai.removeCredential", danger: true }] });
    else if (o.state === "authFailed") out.push({ ...s0, status: t("presentation.selectors.credentials_rejected"), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.update_api_key"), icon: "key", action: "openai.setCredential", primary: true }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (o.blocker) out.push({ ...s0, status: t("presentation.connections_page.needs_attention"), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.set_id_and_api_key"), icon: "key", action: "openai.setCredential", primary: true }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (o.state === "connected") out.push({ ...s0, status: t("common.connected"), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: t("presentation.pages.test"), icon: "beaker", action: "openai.test" }, { label: t("common.reconnect"), icon: "debug-restart", action: "openai.reconnect" }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else out.push({ ...s0, status: o.state === "reconnecting" ? t("common.reconnecting") : t("common.connecting"), tone: "warn", health: "degraded", icon: "sync", actions: [{ label: t("presentation.pages.test"), icon: "beaker", action: "openai.test" }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
  }
  if (s.cloudflare) {
    const c = s.cloudflare;
    const nh = cloudflareNamedHealth(c);
    const n0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "cloudflare-named", title: t("common.cloudflare_named_tunnel"), detail: safe(nh.detail, 200) };
    if (!c.namedEnabled && !c.hasNamedToken) out.push({ ...n0, status: t("presentation.connections_page.not_set_up"), tone: "neutral", health: "notConfigured", icon: "gear", actions: [{ label: t("presentation.selectors.set_tunnel_token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }] });
    else if (!c.namedEnabled) out.push({ ...n0, status: t("common.off"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: t("common.turn_on"), icon: "play", action: "cloudflare.named.enable", primary: true }, { label: t("common.remove_token"), icon: "trash", action: "cloudflare.removeNamedToken", danger: true }] });
    else if (c.blocker) out.push({ ...n0, status: t("presentation.connections_page.needs_attention"), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.set_tunnel_token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }, { label: t("common.open_settings"), icon: "gear", action: "settings.open" }, { label: t("common.turn_off"), icon: "debug-stop", action: "cloudflare.named.disable" }] });
    else {
      const reconnect: Button = { label: t("common.reconnect"), icon: "debug-restart", action: "cloudflare.named.reconnect" };
      const off: Button = { label: t("common.turn_off"), icon: "debug-stop", action: "cloudflare.named.disable" };
      const st = c.named.state;
      if (nh.health === "connected") out.push({ ...n0, status: t("common.ready"), tone: "ok", health: "connected", icon: "pass-filled", actions: [reconnect, off] });
      else if (st === "auth_failed") out.push({ ...n0, status: t("presentation.copy.token_refused"), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.set_tunnel_token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }, off] });
      else if (st === "failed") out.push({ ...n0, status: t("common.failed"), tone: "error", health: "blocked", icon: "error", actions: [{ ...reconnect, primary: true }, off] });
      else if (st === "waiting_for_remote_config" || st === "ready") out.push({ ...n0, status: t("presentation.selectors.waiting_for_route"), tone: "warn", health: "degraded", icon: "sync", actions: [reconnect, off] });
      else out.push({ ...n0, status: st === "retrying" ? t("common.reconnecting") : t("common.connecting"), tone: "warn", health: "degraded", icon: "sync", actions: [reconnect, off] });
    }
    const qh = cloudflareQuickHealth(c);
    const q0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "cloudflare-quick", title: t("ui.models.cloudflare_quick_tunnel"), detail: safe(qh.detail, 200) };
    out.push(c.quick.configured
      ? { ...q0, status: qh.health === "connected" ? t("presentation.selectors.running_public_url") : qh.health === "blocked" ? t("common.error") : t("common.starting_2"), tone: qh.health === "blocked" ? "error" : "warn", health: qh.health, icon: "globe", actions: [{ label: t("common.stop"), icon: "debug-stop", action: "cloudflare.stopQuick", primary: true }] }
      : { ...q0, status: t("common.not_running"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: t("presentation.connections_page.start"), icon: "play", action: "cloudflare.startQuick" }] });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ overview

export interface Readiness {
  headline: string;
  tone: Tone;
  detail: string;
  /** Things to do, most important first. */
  attention: Summary[];
}

export function readiness(st: UiState): Readiness {
  const s = st.snapshot;
  const o = computeOverall(s);
  const attention: Summary[] = [];
  const ws = workspaceSummary(s);
  const gw = gatewaySummary(s);
  if (gw.health !== "connected") attention.push(gw);
  if (!(s.coordination.state === "active" && s.coordination.role === "holder")) attention.push(ws);
  const waiting = approvalsWaiting(st);
  if (waiting > 0) attention.push({ id: "approvals-waiting", title: t("presentation.selectors.approvals_are_waiting_for_you", { count: waiting }), status: t("common.waiting_for_you"), detail: t("presentation.selectors.answer_the_prompt_in_the_editor"), tone: "warn", health: "degraded", icon: "bell", actions: [{ label: t("presentation.selectors.review_operations"), icon: "pulse", route: "operations", primary: true }] });
  const ops = operationsView(st);
  if (ops.state === "ready" && ops.unknown > 0) attention.push({ id: "operations-unknown", title: t("presentation.pages_core.operations_have_an_unknown_outcome", { count: ops.unknown }), status: t("presentation.selectors.needs_your_check"), detail: t("presentation.selectors.codemcp_lost_track_of_how_these"), tone: "error", health: "blocked", icon: "question", actions: [{ label: t("presentation.selectors.review_operations"), icon: "pulse", route: "operations", primary: true }] });
  const tasks = st.agents ? agentSummaries(st.agents, st.now).filter((a) => a.group === "needs") : [];
  if (tasks.length > 0) {
    attention.push({ id: "tasks-need-you", title: t("presentation.selectors.chat_tasks_need_you", { count: tasks.length }), status: t("common.waiting_for_you"), detail: t("presentation.selectors.codemcp_never_sends_a_message_for"), tone: "warn", health: "degraded", icon: "account", actions: [{ label: t("presentation.selectors.open_chat_tasks"), icon: "comment-discussion", route: "agents", primary: true }] });
  }
  const tone: Tone = o.severity === "error" ? "error" : o.severity === "ok" ? (attention.length === 0 ? "ok" : "warn") : "warn";
  let headline: string;
  let detail: string;
  if (o.severity === "error") { headline = t("presentation.selectors.codemcp_needs_attention"); detail = safe(o.detail, 240); }
  else if (o.severity === "pending" || o.severity === "warn") { headline = o.label.charAt(0).toUpperCase() + o.label.slice(1); detail = safe(o.detail, 240); }
  else if (s.coordination.state === "active" && s.coordination.role === "holder") { headline = t("presentation.selectors.ready_this_workspace_is_active"); const pv = policyView(st); detail = pv.state === "ready" ? t("presentation.selectors.mcp_clients_can_use_this_workspace_2", { label: pv.label, meaning: pv.meaning }) : t("presentation.selectors.mcp_clients_can_use_this_workspace"); }
  else if (s.coordination.state === "active") { headline = t("presentation.selectors.ready_but_another_window_is_active"); detail = safe(o.detail, 240); }
  else { headline = t("presentation.selectors.ready_but_no_workspace_is_active"); detail = safe(o.detail, 240); }
  return { headline, tone, detail, attention };
}

// ------------------------------------------------------------------------------------------------ operations

export interface OperationRow {
  id: string;
  kind: string;
  kindLabel: string;
  /** Tool and sanitized summary. */
  title: string;
  caller: string;
  ingress: string;
  state: string;
  stateLabel: string;
  tone: Tone;
  icon: string;
  /** Running work is coarse ("3 min"), finished work exact. */
  duration: string;
  /** What was asked of it and how far that got. */
  cancellation: string;
  /** Whether an end was actually observed: requested is not confirmed. */
  confirmation: string;
  confirmed: boolean;
  canStop: boolean;
  /** Why the Stop button is off; always present when `canStop` is false. */
  stopReason?: string;
  terminal: boolean;
  unknown: boolean;
  blocking: boolean;
  owner: string;
  generation: number;
  parentId?: string;
  outcome?: string;
  /** What is stored of the output: shown, never opened from here. */
  output?: string;
}

export type OperationsView =
  | { state: "unavailable"; reason: string }
  | { state: "loading" }
  | { state: "ready"; rows: OperationRow[]; running: number; blocking: number; unknown: number; total: number; quiescing: boolean; hostAnswered: boolean; blockers: OperationRow[] | undefined; eligible: number };

const TERMINAL = new Set(["completed", "failed", "cancelled", "reconciled"]);
const STATE_LOOK: Record<string, { tone: Tone; icon: string }> = {
  pending: { tone: "warn", icon: "clock" }, running: { tone: "neutral", icon: "sync" }, cancel_requested: { tone: "warn", icon: "stop-circle" }, terminating: { tone: "warn", icon: "sync" },
  completed: { tone: "ok", icon: "pass" }, failed: { tone: "error", icon: "error" }, cancelled: { tone: "neutral", icon: "circle-slash" }, unknown: { tone: "error", icon: "question" }, reconciled: { tone: "neutral", icon: "pass" },
};

export function operationRow(o: OperationView, now: number): OperationRow {
  const terminal = TERMINAL.has(o.state);
  const unknown = o.state === "unknown";
  const look = STATE_LOOK[o.state] ?? { tone: "neutral" as Tone, icon: "circle-outline" };
  const requested = o.state === "cancel_requested" || o.state === "terminating";
  const confirmed = o.confirmed === true;
  const canStop = (o.cancellable || o.terminable) && o.owner !== "user" && !terminal && !unknown;
  const stopReason = canStop ? undefined
    : unknown ? t("presentation.selectors.the_outcome_is_unknown_codemcp_cannot")
    : o.owner === "user" ? t("presentation.selectors.this_is_your_own_session_codemcp")
    : o.stopDisabledReason ? safe(o.stopDisabledReason, 160)
    : t("presentation.pages_core.codemcp_cannot_stop_this");
  const tool = plain(o.tool, 40);
  const summary = plain(redactReport(o.summary), 4096);
  const row: OperationRow = {
    id: plain(o.id, 80),
    kind: o.kind,
    kindLabel: kindLabel(o.kind),
    title: summary === "" || summary === tool ? tool : summary.startsWith(tool) ? summary : `${tool}: ${summary}`,
    caller: safe(o.principal, 40) || t("common.unknown"),
    ingress: ingressLabel(o.ingress),
    state: o.state,
    stateLabel: stateLabel(o.state),
    tone: look.tone,
    icon: look.icon,
    duration: span(terminal ? o.durationMs : Math.max(o.durationMs, now - o.startedAt), !terminal),
    cancellation: requested ? (o.state === "terminating" ? t("presentation.selectors.stopping_not_yet_confirmed") : t("presentation.selectors.stop_requested_not_yet_confirmed"))
      : o.state === "cancelled" ? (confirmed ? t("presentation.selectors.stopped_confirmed") : t("presentation.selectors.stopped_not_confirmed"))
      : unknown ? t("presentation.selectors.not_confirmed_check_it_yourself")
      : terminal ? t("presentation.selectors.not_needed") : t("presentation.selectors.none_requested"),
    confirmation: confirmed ? t("presentation.pages_core.confirmed") : requested ? t("presentation.selectors.requested_only") : unknown || (terminal && o.state !== "reconciled") ? t("presentation.selectors.unconfirmed") : o.state === "reconciled" ? t("presentation.selectors.reconciled_by_you") : t("presentation.selectors.not_applicable"),
    confirmed,
    canStop,
    terminal,
    unknown,
    blocking: o.blocking,
    owner: o.owner,
    generation: o.generation,
  };
  if (stopReason) row.stopReason = stopReason;
  if (o.parentId) row.parentId = plain(o.parentId, 80);
  if (o.outcome) row.outcome = stateLabel(o.outcome);
  if (o.output) row.output = o.output.state === "failed" ? t("presentation.selectors.could_not_be_stored") : o.output.state === "writing" ? t("presentation.selectors.being_stored_kib_so_far", { value: Math.round(o.output.bytes / 1024) }) : t("presentation.selectors.kib_stored_the_caller_reads_it", { value: Math.round(o.output.bytes / 1024), value2: o.output.capped ? t("presentation.selectors.cut_at_the_per_output_limit") : "" });
  return row;
}

/** What the Operations page, the Overview and the sidebar all read for operations. */
export function operationsView(st: UiState): OperationsView {
  if (!attached(st.snapshot)) return { state: "unavailable", reason: t("presentation.selectors.this_window_is_not_attached_to_2") };
  const o = st.operations;
  if (!o) return st.operationsError ? { state: "unavailable", reason: safe(st.operationsError, 200) } : { state: "loading" };
  const rows = o.items.map((i) => operationRow(i, st.now));
  const blockers = o.blockers?.map((i) => operationRow(i, st.now));
  return {
    state: "ready", rows, running: o.counts.running, blocking: o.counts.blocking, unknown: o.counts.unknown, total: o.counts.total, quiescing: o.quiescing, hostAnswered: o.hostAnswered, blockers,
    eligible: (blockers ?? rows.filter((r) => r.blocking)).filter((r) => r.canStop).length,
  };
}

export function approvalsWaiting(st: UiState): number {
  return st.gatewayApprovals?.length ?? st.approvals.pending.length;
}

// ------------------------------------------------------------------------------------------------ permissions

export type PolicyView =
  | { state: "unavailable"; reason: string }
  | { state: "loading" }
  | { state: "ready"; mode: string; label: string; meaning: string; isDefault: boolean; fullControl: boolean; policy: PolicyFacts };

export function policyView(st: UiState): PolicyView {
  if (!attached(st.snapshot)) return { state: "unavailable", reason: t("presentation.selectors.this_window_is_not_attached_to_3") };
  const p = st.policy;
  if (!p) return st.policyError ? { state: "unavailable", reason: safe(st.policyError, 200) } : { state: "loading" };
  // The gateway owns the mode decision, but its English labels are protocol
  // descriptions, not localized UI copy. Use translated, ID-keyed wording for
  // known modes and preserve the literal gateway text for unknown future modes.
  const preset = modeFallbacks()[p.mode];
  const meaning = preset?.text ?? p.modes.find((m) => m.id === p.mode)?.description ?? "";
  return { state: "ready", mode: p.mode, label: preset?.label ?? plain(p.label, 40),
    meaning: plain(meaning, 200), isDefault: p.mode === p.default, fullControl: p.mode === "full_control", policy: p };
}

/** The mode in a few words, for rows and tooltips. */
export const modeWords = (v: PolicyView): string => (v.state === "ready" ? v.label : v.state === "loading" ? t("common.checking") : t("common.unknown_2"));

export function nextAction(st: UiState): Button | undefined {
  return readiness(st).attention[0]?.actions[0];
}