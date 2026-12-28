// One place that turns real state into short, honest summaries. The native sidebar and the Control Center both read these, so
// they cannot disagree. Nothing here is assumed healthy: a missing answer is "unknown", and cached facts are dropped as soon as
// the gateway is no longer attached.
import { t } from "../../i18n.js";
import type { Health, OperationView, PolicyFacts, UiState } from "../models.js";
import { cloudflareNamedHealth, cloudflareQuickHealth, nativeHealth, openaiHealth, redactReport } from "../models.js";
import { computeOverall, problemDetail, updateNeeded, type Snapshot } from "../status.js";
import type { Button } from "./actions.js";
import type { Tone } from "./blocks.js";
import { ingressLabel, integrationStateWord, kindLabel, modeFallbacks, plain, span, stateLabel } from "./copy.js";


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
  /** Icon name. */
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
  // The editor knows the name whether or not the gateway answers; the gateway only repeats what this window told it.
  const name = s.workspaceName ?? (noFolder(s) ? undefined : c.windows.find((w) => w.windowId === c.youId)?.label ?? s.folders?.[0]);
  return plain(name ?? t("ui.activate.no_folder"), 40);
}

export const noFolder = (s: Snapshot): boolean => s.folders?.length === 0;

/** The headline of the overall state as a title. */
export function overallTitle(s: Snapshot): string {
  const label = computeOverall(s).label;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function workspaceSummary(s: Snapshot): Summary {
  const lease = leaseSummary(s);
  const p = noFolder(s) ? undefined : s.coordination.problem;
  return p ? { ...lease, status: p.what === "folders" ? t("presentation.selectors.folders_not_registered") : t("presentation.selectors.active_here_not_ready"), detail: safe(problemDetail(p), 240), tone: "warn", health: "degraded", icon: "warning" } : lease;
}

function leaseSummary(s: Snapshot): Summary {
  const c = s.coordination;
  const title = workspaceName(s);
  const base = { id: "workspace", title };
  if (noFolder(s) && c.state !== "blocked" && c.state !== "transferring") {
    return { ...base, status: t("presentation.selectors.open_a_folder"), detail: t("presentation.selectors.open_a_folder_detail"), tone: "neutral", health: "inactive", icon: "folder", actions: [] };
  }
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
    default: {
      const actions: Button[] = [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }];
      switch (s.link.state) {
        // The gateway's own row carries the colour: this one only says what follows for the workspace.
        case "failed": case "stopped":
          return { ...base, status: t("presentation.selectors.cannot_be_activated_yet"), detail: gatewaySummary(s).detail ?? "", tone: "neutral", health: "degraded", icon: "circle-slash", actions };
        case "reconnecting":
          return { ...base, status: t("common.reconnecting"), detail: t("presentation.selectors.reconnects_by_itself"), tone: "warn", health: "degraded", icon: "sync", actions };
        default:
          return { ...base, status: attached(s) ? t("presentation.selectors.unable_to_verify") : t("common.connecting"), detail: t("presentation.selectors.this_window_has_not_heard_from"), tone: "warn", health: "degraded", icon: "sync", actions };
      }
    }
  }
}

export function gatewaySummary(s: Snapshot): Summary {
  const base = { id: "gateway", title: t("presentation.selectors.mcp_gateway") };
  const diag: Button = { label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics", primary: true };
  const restart: Button = { label: t("common.restart_gateway"), icon: "debug-restart", action: "gateway.restart", danger: true };
  if (updateNeeded(s)) {
    return { ...base, status: t("common.stopped"), detail: t("ui.status.update_codemcp_detail"), tone: "warn", health: "blocked", icon: "warning", actions: [
      { label: t("presentation.selectors.open_extension_page"), icon: "link-external", action: "extension.open", primary: true },
      { label: t("presentation.selectors.try_again"), icon: "debug-restart", action: "gateway.restart" },
      { ...diag, primary: false },
    ] };
  }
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

// ------------------------------------------------------------------------------------------------ browser

export function browserSummary(st: UiState): Summary {
  const s = st.snapshot;
  const base = { id: "browser", title: t("common.browser") };
  const to: Button = { label: t("presentation.connections_page.configure"), icon: "settings-gear", route: "browser" };
  if (!attached(s)) return { ...base, status: t("presentation.copy.not_tested_in_this_window"), detail: t("presentation.selectors.the_gateway_is_not_attached_so"), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
  const fact = st.browserHub?.camoufox;
  const label = t("presentation.browser_page.camoufox");
  const reason = fact?.error ? safe(fact.error.message, 160) : fact?.unsupportedReason ? safe(fact.unsupportedReason, 160) : undefined;
  const detail = reason ? { detail: reason } : {};
  switch (fact?.state) {
    case undefined: return { ...base, title: label, status: t("presentation.copy.not_tested_in_this_window"), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
    case "ready": case "installed": return { ...base, title: label, status: t("common.available"), ...detail, tone: "ok", health: "connected", icon: "browser", actions: [to] };
    case "unsupported": return { ...base, title: label, status: t("common.unavailable"), detail: reason ?? t("presentation.selectors.this_editor_or_setup_cannot_provide"), tone: "warn", health: "unsupported", icon: "browser", actions: [{ ...to, primary: true }] };
    case "disabled": return { ...base, title: label, status: t("common.off"), ...detail, tone: "neutral", health: "inactive", icon: "browser", actions: [to] };
    default: return { ...base, title: label, status: t("presentation.copy.needs_your_action"), ...detail, tone: "warn", health: "degraded", icon: "browser", actions: [{ ...to, primary: true }] };
  }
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
    if (lh?.elsewhere === true) return { ...base, status: t("presentation.selectors.on_in_another_editor"), detail: `${t("ui.models.set_up_by_another_editor")}${stale}`, tone: "ok", health: "connected", icon: "pass-filled", actions: [turnOff] };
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
    if (!o.enabled && o.state !== undefined) out.push({ ...s0, status: t("presentation.selectors.on_in_another_editor"), tone: h.health === "connected" ? "ok" : "warn", health: h.health, icon: "cloud", actions: [{ label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (!o.enabled && !(o.hasCredential && o.tunnelId)) out.push({ ...s0, status: t("presentation.connections_page.not_set_up"), tone: "neutral", health: "notConfigured", icon: "gear", actions: [{ label: t("presentation.selectors.set_id_and_api_key"), icon: "key", action: "openai.setCredential", primary: true }] });
    else if (!o.enabled) out.push({ ...s0, status: t("common.off"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: t("common.turn_on"), icon: "play", action: "openai.enable", primary: true }, { label: t("presentation.selectors.remove_api_key"), icon: "trash", action: "openai.removeCredential", danger: true }] });
    else if (o.state === "authFailed") out.push({ ...s0, status: t("presentation.selectors.credentials_rejected"), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.update_api_key"), icon: "key", action: "openai.setCredential", primary: true }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (o.blocker) out.push({ ...s0, status: t("presentation.connections_page.needs_attention"), tone: "error", health: "blocked", icon: "error", actions: [{ label: t("presentation.selectors.set_id_and_api_key"), icon: "key", action: "openai.setCredential", primary: true }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (o.state === "connected") out.push({ ...s0, status: t("common.connected"), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: t("presentation.pages.test"), icon: "beaker", action: "openai.test" }, { label: t("common.reconnect"), icon: "debug-restart", action: "openai.reconnect" }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    // A tunnel that ended by itself: the gateway dials again within a second or so, and the button does it now.
    else if (o.state === "stopped") out.push({ ...s0, status: integrationStateWord(o.state), tone: "warn", health: "inactive", icon: "debug-stop", actions: [{ label: t("common.reconnect"), icon: "debug-restart", action: "openai.reconnect", primary: true }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
    else out.push({ ...s0, status: o.state === "reconnecting" ? t("common.reconnecting") : t("common.connecting"), tone: "warn", health: "degraded", icon: "sync", actions: [{ label: t("presentation.pages.test"), icon: "beaker", action: "openai.test" }, { label: t("common.reconnect"), icon: "debug-restart", action: "openai.reconnect" }, { label: t("common.turn_off"), icon: "debug-stop", action: "openai.disable" }] });
  }
  if (s.cloudflare) {
    const c = s.cloudflare;
    const nh = cloudflareNamedHealth(c);
    const n0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "cloudflare-named", title: t("common.cloudflare_named_tunnel"), detail: safe(nh.detail, 200) };
    if (!c.namedEnabled && c.named.configured) out.push({ ...n0, status: t("presentation.selectors.on_in_another_editor"), tone: nh.health === "connected" ? "ok" : "warn", health: nh.health, icon: "cloud", actions: [{ label: t("common.turn_off"), icon: "debug-stop", action: "cloudflare.named.disable" }] });
    else if (!c.namedEnabled && !c.hasNamedToken) out.push({ ...n0, status: t("presentation.connections_page.not_set_up"), tone: "neutral", health: "notConfigured", icon: "gear", actions: [{ label: t("presentation.selectors.set_tunnel_token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }] });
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
      else if (st === "stopped" || st === "stopping") out.push({ ...n0, status: integrationStateWord(st), tone: "warn", health: nh.health, icon: "debug-stop", actions: [{ ...reconnect, primary: true }, off] });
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
  // Without the gateway the workspace has no step of its own: the gateway's says it already.
  if (!(s.coordination.state === "unknown" && gw.health !== "connected") && (s.coordination.problem || !(s.coordination.state === "active" && s.coordination.role === "holder"))) attention.push(ws);
  const waiting = approvalsWaiting(st);
  if (waiting > 0) attention.push({ id: "approvals-waiting", title: t("presentation.selectors.approvals_are_waiting_for_you", { count: waiting }), status: t("common.waiting_for_you"), detail: t("presentation.selectors.answer_the_prompt_in_the_editor"), tone: "warn", health: "degraded", icon: "bell", actions: [{ label: t("presentation.selectors.review_operations"), icon: "pulse", action: "ui.operation.tab", target: "approvals", primary: true }] });
  const ops = operationsView(st);
  if (ops.state === "ready" && ops.unknown > 0) attention.push({ id: "operations-unknown", title: t("presentation.pages_core.operations_have_an_unknown_outcome", { count: ops.unknown }), status: t("presentation.selectors.needs_your_check"), detail: t("presentation.selectors.codemcp_lost_track_of_how_these"), tone: "error", health: "blocked", icon: "question", actions: [{ label: t("presentation.selectors.review_operations"), icon: "pulse", route: "operations", primary: true }] });
  const tone: Tone = o.severity === "error" ? "error" : o.severity === "ok" ? (attention.length === 0 ? "ok" : "warn") : "warn";
  let headline: string;
  let detail: string;
  if (o.severity === "error") { headline = t("presentation.selectors.codemcp_needs_attention"); detail = safe(o.detail, 240); }
  else if (o.severity === "pending" || o.severity === "warn") { headline = overallTitle(s); detail = safe(o.detail, 240); }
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