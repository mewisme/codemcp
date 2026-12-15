// One place that turns real state into short, honest summaries. The native sidebar and the Control Center both read these, so
// they cannot disagree. Nothing here is assumed healthy: a missing answer is "unknown", and cached facts are dropped as soon as
// the gateway is no longer attached.
import { tr } from "../../i18n.js";
import type { AgentRow, BrowserStatus, Health, OperationView, PolicyFacts, ProviderRow, UiState } from "../models.js";
import { cloudflareNamedHealth, cloudflareQuickHealth, nativeHealth, openaiHealth, redactReport } from "../models.js";
import { computeOverall, type Snapshot } from "../status.js";
import type { Button } from "./actions.js";
import type { Tone } from "./blocks.js";
import { ago, devOnlySuffix, ingressLabel, kindLabel, modeFallbacks, modeWord, plain, providerName, span, stateLabel } from "./copy.js";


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
const attached = (s: Snapshot): boolean => s.companion.state === "connected" && s.link.state === "attached";

// ------------------------------------------------------------------------------------------------ workspace and gateway

export function workspaceName(s: Snapshot): string {
  const c = s.coordination;
  return plain(c.windows.find((w) => w.windowId === c.youId)?.label ?? tr("(no folder)"), 40);
}

export function workspaceSummary(s: Snapshot): Summary {
  const c = s.coordination;
  const title = workspaceName(s);
  const base = { id: "workspace", title };
  switch (c.state) {
    case "blocked":
      return { ...base, status: tr("Needs attention"), detail: tr("The active workspace is blocked ({0}). A command that was running may still be changing files; confirm it ended, then reconcile.", c.blockedReason ?? tr("unknown")), tone: "error", health: "blocked", icon: "error", actions: [{ label: tr("Reconcile"), icon: "debug-restart", action: "workspace.reconcile", primary: true }] };
    case "transferring":
      return { ...base, status: tr("Handing off…"), detail: tr("The active workspace is moving to another window."), tone: "warn", health: "degraded", icon: "sync", actions: [] };
    case "active":
      return c.role === "holder"
        ? { ...base, status: tr("Active in this window"), detail: tr("MCP tools run in this workspace."), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: tr("Deactivate"), icon: "circle-slash", action: "workspace.deactivate" }] }
        : { ...base, status: tr("Active in another window"), detail: tr("{0} is the active workspace. Only one workspace is active at a time.", plain(c.holderLabel ?? tr("Another window"), 40)), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: tr("Activate here"), icon: "circle-large-filled", action: "workspace.activate", primary: true }] };
    case "none":
      return { ...base, status: tr("Not active"), detail: tr("No workspace is active, so MCP clients cannot use tools yet."), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: tr("Activate here"), icon: "circle-large-filled", action: "workspace.activate", primary: true }] };
    default:
      return { ...base, status: attached(s) ? tr("Unable to verify") : tr("Connecting…"), detail: tr("This window has not heard from the gateway about the active workspace yet."), tone: "warn", health: "degraded", icon: "sync", actions: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" }] };
  }
}

export function gatewaySummary(s: Snapshot): Summary {
  const base = { id: "gateway", title: tr("MCP Gateway") };
  const diag: Button = { label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics", primary: true };
  const restart: Button = { label: tr("Restart gateway"), icon: "debug-restart", action: "gateway.restart", danger: true };
  if (s.companion.state !== "connected") {
    const what = s.companion.state === "connecting" ? undefined : s.companion.reason;
    return s.companion.state === "connecting"
      ? { ...base, status: tr("Starting…"), detail: tr("Waiting for the workspace side of the extension."), tone: "warn", health: "degraded", icon: "sync", actions: [] }
      : { ...base, status: tr("Unavailable"), detail: safe(tr("The workspace side is {0}: {1}", s.companion.state, what ?? ""), 200), tone: "error", health: "blocked", icon: "error", actions: [diag] };
  }
  switch (s.link.state) {
    case "attached": {
      const n = nativeHealth(s);
      return n.health === "connected"
        ? { ...base, status: tr("Ready"), detail: s.link.owner ? tr("Gateway {0}, started by this window.", s.link.gatewayVersion) : tr("Gateway {0}.", s.link.gatewayVersion), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: tr("View connection"), icon: "plug", route: "connections" }] }
        : { ...base, status: tr("Ready, limited"), detail: n.detail, tone: "warn", health: "degraded", icon: "warning", actions: [diag] };
    }
    case "connecting": return { ...base, status: tr("Starting…"), detail: tr("Attaching to the gateway."), tone: "warn", health: "degraded", icon: "sync", actions: [] };
    case "reconnecting": return { ...base, status: tr("Reconnecting…"), detail: safe(tr("Attempt {0}: {1}", s.link.attempt, s.link.reason), 200), tone: "warn", health: "degraded", icon: "sync", actions: [diag] };
    case "stopped": return { ...base, status: tr("Stopped"), detail: tr("The gateway link is stopped."), tone: "neutral", health: "inactive", icon: "circle-slash", actions: [restart, { ...diag, primary: false }] };
    case "failed": return { ...base, status: tr("Unavailable"), detail: safe(s.link.reason, 200), tone: "error", health: "blocked", icon: "error", actions: [diag, restart] };
  }
}

// ------------------------------------------------------------------------------------------------ providers and browser

const ORDER = ["chatgpt-web", "claude-chat"];

export function providerSummary(p: ProviderRow, now: number): Summary {
  const name = providerName(p.id);
  const verifiedAt = typeof p.lastVerifiedAt === "number" && p.lastVerifiedAt > 0 ? p.lastVerifiedAt : undefined;
  const last = verifiedAt === undefined ? tr("Not verified yet") : tr("Verified {0}", ago(now - verifiedAt));
  // A verified state older than its lifetime is not verified any more, whatever the cached row says.
  const status = p.status === "connected_verified" && verifiedAt !== undefined && typeof p.ttlMs === "number" && now - verifiedAt > p.ttlMs ? "unknown_stale" : p.status;
  const login = (label = tr("Log in"), primary = true): Button => ({ label, icon: "sign-in", action: "provider.login", target: p.id, primary });
  const check = (primary: boolean): Button => ({ label: tr("Check sign-in"), icon: "verified", action: "provider.verify", target: p.id, primary });
  const base = { id: `provider.${p.id}`, title: name };
  switch (status) {
    case "connected_verified":
      return { ...base, status: tr("Connected"), detail: tr("{0}. Only a check inside your own signed-in browser proves this; it reads no cookies or page text.", last), tone: "ok", health: "connected", icon: "verified-filled", actions: [check(false)] };
    case "login_in_progress":
      return p.loginTabOpen === true
        ? { ...base, status: tr("Finish signing in"), detail: tr("Sign in in the browser tab, then choose Done signing in."), tone: "warn", health: "degraded", icon: "account", actions: [{ label: tr("Done signing in"), icon: "check", action: "provider.done", target: p.id, primary: true }] }
        : { ...base, status: tr("Sign-in not finished"), detail: tr("The sign-in tab was closed before you said you were done."), tone: "warn", health: "degraded", icon: "account", actions: [login(tr("Log in again"))] };
    case "verifying":
      return { ...base, status: tr("Checking sign-in…"), detail: tr("A check is running; no second request is started."), tone: "warn", health: "degraded", icon: "sync", actions: [] };
    case "unknown_stale":
      return { ...base, status: tr("Sign-in needs checking"), detail: tr("{0}. Check again before relying on it.", last), tone: "warn", health: "degraded", icon: "question", actions: [check(true), login(tr("Log in again"), false)] };
    case "expired":
      return { ...base, status: tr("Signed out"), detail: tr("The provider no longer accepts the saved sign-in."), tone: "error", health: "blocked", icon: "account", actions: [login(tr("Log in again"))] };
    default:
      return { ...base, status: tr("Not connected"), detail: tr("You have not signed in to this provider from CodeMCP."), tone: "neutral", health: "notConfigured", icon: "account", actions: [login()] };
  }
}

export function providerSummaries(st: UiState): Summary[] {
  const s = st.snapshot;
  if (!attached(s)) {
    return ORDER.map((id) => ({ id: `provider.${id}`, title: providerName(id), status: tr("Gateway unavailable"), detail: tr("Sign-in states come from the gateway, which is not attached right now. Nothing is assumed."), tone: "neutral" as Tone, health: "degraded" as Health, icon: "account", actions: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" as const }] }));
  }
  if (!st.providers) {
    return ORDER.map((id) => ({ id: `provider.${id}`, title: providerName(id), status: st.providersError ? tr("Unavailable") : tr("Checking…"), detail: st.providersError ? safe(st.providersError, 200) : tr("Waiting for the gateway."), tone: (st.providersError ? "warn" : "neutral") as Tone, health: "degraded" as Health, icon: "account", actions: [] }));
  }
  const known = [...st.providers].sort((a, b) => (ORDER.indexOf(a.id) + 1 || 99) - (ORDER.indexOf(b.id) + 1 || 99));
  return known.map((p) => providerSummary(p, st.now));
}

export function browserSummary(st: UiState): Summary {
  const s = st.snapshot;
  const base = { id: "browser", title: tr("Browser") };
  const to: Button = { label: tr("Configure"), icon: "settings-gear", route: "browser" };
  if (!attached(s)) return { ...base, status: tr("Not tested in this window"), detail: tr("The gateway is not attached, so the browser cannot be asked."), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
  const b: BrowserStatus | undefined = st.browser;
  if (!b) return { ...base, status: tr("Not tested in this window"), detail: st.providersError ? safe(st.providersError, 200) : tr("Waiting for the gateway."), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
  const chosen = b.adapters.find((a) => a.adapter === (b.backend === "external" ? "external" : "integrated"));
  const label = b.backend === "external" ? tr("Installed browser") : tr("Integrated Browser");
  const reason = chosen?.reason ? safe(chosen.reason, 160) : undefined;
  switch (chosen?.state) {
    case "available": return { ...base, title: label, status: b.backend === "external" ? tr("Available (you chose it)") : tr("Available"), ...(reason ? { detail: reason } : {}), tone: "ok", health: "connected", icon: "browser", actions: [to] };
    case "requires_user_action": return { ...base, title: label, status: tr("Needs your action"), ...(reason ? { detail: reason } : {}), tone: "warn", health: "degraded", icon: "browser", actions: [{ ...to, primary: true }] };
    case "disabled": return { ...base, title: label, status: tr("Off"), ...(reason ? { detail: reason } : {}), tone: "neutral", health: "inactive", icon: "browser", actions: [to] };
    case undefined: return { ...base, title: label, status: tr("Not tested in this window"), tone: "neutral", health: "degraded", icon: "browser", actions: [to] };
    default: return { ...base, title: label, status: tr("Unavailable"), detail: reason ?? tr("This editor or setup cannot provide it. Browser tools report that plainly; nothing else is affected."), tone: "warn", health: "unsupported", icon: "browser", actions: [{ ...to, primary: true }] };
  }
}

// ------------------------------------------------------------------------------------------------ chat tasks

export type AgentGroup = "needs" | "active" | "blocked" | "finished";
export function groupLabel(g: AgentGroup): string {
  switch (g) {
    case "needs": return tr("Needs you");
    case "active": return tr("In progress");
    case "blocked": return tr("Blocked or failed");
    case "finished": return tr("Finished");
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
  return p === "" ? tr("Chat task {0}", plain(r.agentId, 24)) : p;
}

export function agentSummary(r: AgentRow, now: number): AgentSummary {
  const opened = r.chatMode !== undefined && r.chatMode !== null;
  const mode = r.chatMode ? (modeWord(r.chatMode) ?? plain(r.chatMode, 40)) : undefined;
  const t = typeof r.updatedAtUnixMs === "number" ? ago(now - r.updatedAtUnixMs) : "";
  const open: Button = { label: tr("Open chat"), icon: "comment-discussion", action: "agent.openChat", target: r.agentId, primary: true };
  const paste: Button = { label: tr("Paste reply"), icon: "arrow-down", action: "agent.pasteReply", target: r.agentId, primary: true };
  const view: Button = { label: tr("View result"), icon: "eye", action: "ui.agent.select", target: r.agentId };
  const cancel: Button = { label: tr("Cancel task"), icon: "stop-circle", action: "agent.cancel", target: r.agentId, danger: true };
  const again: Button = { label: tr("Start again"), icon: "debug-restart", action: "agent.revive", target: r.agentId };
  const pName = providerName(r.provider);
  const base = { id: `agent.${r.agentId}`, title: taskTitle(r), agentId: r.agentId, provider: r.provider, providerName: pName, purpose: taskTitle(r), updated: t, attempt: r.attempt ?? 1, hasResult: r.resultJson !== undefined && r.resultJson !== null, ...(mode ? { mode } : {}), ...(r.parentId ? { parentId: r.parentId } : {}) };
  const msg = r.statusMessage ? safe(r.statusMessage, 200) : undefined;
  switch (r.state) {
    case "awaiting_login":
      return { ...base, group: "needs", status: tr("Sign in to {0} first", pName), detail: msg ?? "The chat cannot open until you are signed in.", tone: "warn", health: "degraded", icon: "account", actions: [{ label: tr("Log in"), icon: "sign-in", action: "provider.login", target: r.provider, primary: true }, cancel] };
    case "needs_user_action":
      return opened
        ? { ...base, group: "needs", status: tr("Paste the reply to continue"), detail: tr("Send the prompt in the chat yourself, then hand the reply back."), tone: "warn", health: "degraded", icon: "account", actions: [paste, { label: tr("Copy prompt"), icon: "copy", action: "agent.copyPrompt", target: r.agentId }, cancel] }
        : { ...base, group: "needs", status: tr("Waiting for your action"), detail: tr("Open the private chat; CodeMCP then copies the prompt for you to send."), tone: "warn", health: "degraded", icon: "account", actions: [open, cancel] };
    case "idle": return { ...base, group: "finished", status: tr("Reply received"), detail: tr("The reply is stored as untrusted text."), tone: "ok", health: "inactive", icon: "pass", actions: [view, { ...paste, primary: false, label: tr("Paste another reply") }] };
    case "completed": return { ...base, group: "finished", status: tr("Completed"), detail: tr("The reply is stored as untrusted text."), tone: "ok", health: "inactive", icon: "pass", actions: [view] };
    case "cancelled": return { ...base, group: "finished", status: tr("Cancelled"), tone: "neutral", health: "inactive", icon: "circle-slash", actions: [] };
    case "failed": return { ...base, group: "blocked", status: tr("Failed"), ...(msg || r.error ? { detail: safe(msg ?? r.error ?? "", 200) } : {}), tone: "error", health: "blocked", icon: "error", actions: r.resumable === true ? [again] : [] };
    case "interrupted": return { ...base, group: "blocked", status: tr("Interrupted"), ...(msg ? { detail: msg } : {}), tone: "error", health: "blocked", icon: "error", actions: r.resumable === true ? [again] : [] };
    case "uncertain": return { ...base, group: "blocked", status: tr("Outcome unknown"), detail: msg ?? "CodeMCP cannot tell whether the last step happened. Nothing was marked complete.", tone: "error", health: "blocked", icon: "question", actions: r.resumable === true ? [again] : [] };
    case "provider_blocked": return { ...base, group: "blocked", status: tr("Unavailable for this provider"), detail: tr("The provider's terms do not permit unattended use, so nothing was started."), tone: "error", health: "blocked", icon: "shield", actions: [view] };
    default:
      return { ...base, group: "active", status: QUIET.has(r.state) ? (r.state === "queued" ? tr("Queued") : r.state === "starting" ? tr("Starting…") : tr("In progress")) : plain(r.state, 30), ...(msg ? { detail: msg } : {}), tone: "neutral", health: "inactive", icon: "circle-filled", actions: [cancel] };
  }
}

const GROUP_RANK: Record<AgentGroup, number> = { needs: 0, active: 1, blocked: 2, finished: 3 };

export function agentSummaries(rows: AgentRow[], now: number): AgentSummary[] {
  return rows.map((r) => agentSummary(r, now)).map((s, i) => ({ s, i })).sort((a, b) => GROUP_RANK[a.s.group] - GROUP_RANK[b.s.group] || a.i - b.i).map((x) => x.s);
}

/** What the tasks view says when it has no list to show. */
export function agentsAvailability(st: UiState): { state: "unavailable" | "empty" | "list"; reason?: string } {
  if (!st.agents) return { state: "unavailable", reason: st.agentsError ? safe(st.agentsError, 200) : (attached(st.snapshot) ? tr("The workspace host has not answered yet.") : tr("This window is not attached to the gateway yet.")) };
  return st.agents.length === 0 ? { state: "empty" } : { state: "list" };
}

// ------------------------------------------------------------------------------------------------ connections

/** The opt-in loopback endpoint: Off is a normal state; the connection can be copied only while it is on and published. */
export function localSummary(s: Snapshot, g: Summary = gatewaySummary(s)): Summary {
  const base = { id: "local", title: tr("Local MCP") };
  if (!attached(s)) return { ...base, status: g.status, ...(g.detail ? { detail: g.detail } : {}), tone: g.tone, health: g.health, icon: "plug", actions: g.actions };
  const lh = s.localHttp;
  const actual = lh?.actual;
  const stale = lh?.stale === true ? ` ${tr("Last known: the gateway did not answer.")}` : "";
  const turnOn: Button = { label: tr("Turn on"), icon: "play", action: "localHttp.enable", primary: true };
  const turnOff: Button = { label: tr("Turn off"), icon: "debug-stop", action: "localHttp.disable" };
  const copy = (reason: string | undefined): Button => ({ label: tr("Copy connection"), icon: "link", action: "gateway.copyConnection", ...(reason !== undefined ? { disabledReason: reason } : { primary: true }) });
  if (actual?.enabled === true) {
    if (lh && !lh.enabled) return { ...base, status: tr("Turning off…"), detail: `${tr("The setting is off; the gateway is closing the endpoint.")}${stale}`, tone: "warn", health: "degraded", icon: "sync", actions: [copy(tr("Turn on Local MCP HTTP first."))] };
    return { ...base, status: tr("On (this machine only)"), detail: `${tr("Loopback only, protected by a random bearer token that changes each time it is turned on.")}${stale}`, tone: "ok", health: "connected", icon: "pass-filled", actions: [copy(lh?.descriptorPresent === false ? tr("The gateway has not published its endpoint yet.") : undefined), turnOff] };
  }
  if (lh?.enabled === true) {
    if (actual?.error) return { ...base, status: tr("Could not turn on"), detail: safe(actual.error, 200), tone: "error", health: "blocked", icon: "error", actions: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics", primary: true }, turnOff] };
    return { ...base, status: tr("Turning on…"), detail: `${tr("Waiting for the gateway to open the endpoint.")}${stale}`, tone: "warn", health: "degraded", icon: "sync", actions: [turnOff] };
  }
  return { ...base, status: tr("Off"), detail: `${tr("No listening socket and no token. Turn it on for local MCP clients; the tunnels and OAuth do not need it.")}${stale}`, tone: "neutral", health: "inactive", icon: "circle-outline", actions: [turnOn, copy(tr("Turn on Local MCP HTTP first."))] };
}

export function connectionSummaries(s: Snapshot): Summary[] {
  const out: Summary[] = [];
  const g = gatewaySummary(s);
  out.push(localSummary(s, g));
  if (s.openai) {
    const o = s.openai;
    const h = openaiHealth(o);
    const s0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "openai", title: tr("OpenAI Secure Tunnel"), detail: safe(h.detail, 200) };
    if (!o.enabled && !(o.hasCredential && o.tunnelId)) out.push({ ...s0, status: tr("Not set up"), tone: "neutral", health: "notConfigured", icon: "gear", actions: [{ label: tr("Set ID and API key"), icon: "key", action: "openai.setCredential", primary: true }] });
    else if (!o.enabled) out.push({ ...s0, status: tr("Off"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: tr("Turn on"), icon: "play", action: "openai.enable", primary: true }, { label: tr("Remove API key"), icon: "trash", action: "openai.removeCredential", danger: true }] });
    else if (o.state === "authFailed") out.push({ ...s0, status: tr("Credentials rejected"), tone: "error", health: "blocked", icon: "error", actions: [{ label: tr("Update API key"), icon: "key", action: "openai.setCredential", primary: true }, { label: tr("Turn off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (o.blocker) out.push({ ...s0, status: tr("Needs attention"), tone: "error", health: "blocked", icon: "error", actions: [{ label: tr("Set ID and API key"), icon: "key", action: "openai.setCredential", primary: true }, { label: tr("Turn off"), icon: "debug-stop", action: "openai.disable" }] });
    else if (o.state === "connected") out.push({ ...s0, status: tr("Connected"), tone: "ok", health: "connected", icon: "pass-filled", actions: [{ label: tr("Test"), icon: "beaker", action: "openai.test" }, { label: tr("Reconnect"), icon: "debug-restart", action: "openai.reconnect" }, { label: tr("Turn off"), icon: "debug-stop", action: "openai.disable" }] });
    else out.push({ ...s0, status: o.state === "reconnecting" ? tr("Reconnecting…") : tr("Connecting…"), tone: "warn", health: "degraded", icon: "sync", actions: [{ label: tr("Test"), icon: "beaker", action: "openai.test" }, { label: tr("Turn off"), icon: "debug-stop", action: "openai.disable" }] });
  }
  if (s.cloudflare) {
    const c = s.cloudflare;
    const nh = cloudflareNamedHealth(c);
    const n0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "cloudflare-named", title: tr("Cloudflare Named Tunnel"), detail: safe(nh.detail, 200) };
    if (!c.namedEnabled && !c.hasNamedToken) out.push({ ...n0, status: tr("Not set up"), tone: "neutral", health: "notConfigured", icon: "gear", actions: [{ label: tr("Set tunnel token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }] });
    else if (!c.namedEnabled) out.push({ ...n0, status: tr("Off"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: tr("Turn on"), icon: "play", action: "cloudflare.named.enable", primary: true }, { label: tr("Remove token"), icon: "trash", action: "cloudflare.removeNamedToken", danger: true }] });
    else if (c.blocker) out.push({ ...n0, status: tr("Needs attention"), tone: "error", health: "blocked", icon: "error", actions: [{ label: tr("Set tunnel token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }, { label: tr("Open settings"), icon: "gear", action: "settings.open" }, { label: tr("Turn off"), icon: "debug-stop", action: "cloudflare.named.disable" }] });
    else {
      const reconnect: Button = { label: tr("Reconnect"), icon: "debug-restart", action: "cloudflare.named.reconnect" };
      const off: Button = { label: tr("Turn off"), icon: "debug-stop", action: "cloudflare.named.disable" };
      const st = c.named.state;
      if (nh.health === "connected") out.push({ ...n0, status: tr("Ready"), tone: "ok", health: "connected", icon: "pass-filled", actions: [reconnect, off] });
      else if (st === "auth_failed") out.push({ ...n0, status: tr("Token refused"), tone: "error", health: "blocked", icon: "error", actions: [{ label: tr("Set tunnel token"), icon: "key", action: "cloudflare.setNamedToken", primary: true }, off] });
      else if (st === "failed") out.push({ ...n0, status: tr("Failed"), tone: "error", health: "blocked", icon: "error", actions: [{ ...reconnect, primary: true }, off] });
      else if (st === "waiting_for_remote_config" || st === "ready") out.push({ ...n0, status: tr("Waiting for route"), tone: "warn", health: "degraded", icon: "sync", actions: [reconnect, off] });
      else out.push({ ...n0, status: st === "retrying" ? tr("Reconnecting…") : tr("Connecting…"), tone: "warn", health: "degraded", icon: "sync", actions: [reconnect, off] });
    }
    const qh = cloudflareQuickHealth(c);
    const q0: Omit<Summary, "status" | "tone" | "health" | "icon" | "actions"> = { id: "cloudflare-quick", title: `${tr("Cloudflare Quick Tunnel")}${devOnlySuffix()}`, detail: safe(qh.detail, 200) };
    out.push(c.quick.configured
      ? { ...q0, status: qh.health === "connected" ? tr("Running (public URL)") : qh.health === "blocked" ? tr("Error") : tr("Starting…"), tone: qh.health === "blocked" ? "error" : "warn", health: qh.health, icon: "globe", actions: [{ label: tr("Stop"), icon: "debug-stop", action: "cloudflare.stopQuick", primary: true }] }
      : { ...q0, status: tr("Not running"), tone: "neutral", health: "inactive", icon: "circle-outline", actions: [{ label: tr("Start"), icon: "play", action: "cloudflare.startQuick" }] });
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
  if (waiting > 0) attention.push({ id: "approvals-waiting", title: waiting === 1 ? tr("1 approval is waiting for you") : tr("{0} approvals are waiting for you", waiting), status: tr("Waiting for you"), detail: tr("Answer the prompt in the editor. A request that is not answered in time is denied."), tone: "warn", health: "degraded", icon: "bell", actions: [{ label: tr("Review operations"), icon: "pulse", route: "operations", primary: true }] });
  const ops = operationsView(st);
  if (ops.state === "ready" && ops.unknown > 0) attention.push({ id: "operations-unknown", title: ops.unknown === 1 ? tr("1 operation has an unknown outcome") : tr("{0} operations have an unknown outcome", ops.unknown), status: tr("Needs your check"), detail: tr("CodeMCP lost track of how these ended. Check them yourself, then reconcile the workspace."), tone: "error", health: "blocked", icon: "question", actions: [{ label: tr("Review operations"), icon: "pulse", route: "operations", primary: true }] });
  const tasks = st.agents ? agentSummaries(st.agents, st.now).filter((a) => a.group === "needs") : [];
  if (tasks.length > 0) {
    attention.push({ id: "tasks-need-you", title: tasks.length === 1 ? tr("1 chat task needs you") : tr("{0} chat tasks need you", tasks.length), status: tr("Waiting for you"), detail: tr("CodeMCP never sends a message for you; each task waits until you act."), tone: "warn", health: "degraded", icon: "account", actions: [{ label: tr("Open chat tasks"), icon: "comment-discussion", route: "agents", primary: true }] });
  }
  const tone: Tone = o.severity === "error" ? "error" : o.severity === "ok" ? (attention.length === 0 ? "ok" : "warn") : "warn";
  let headline: string;
  let detail: string;
  if (o.severity === "error") { headline = tr("CodeMCP needs attention"); detail = safe(o.detail, 240); }
  else if (o.severity === "pending" || o.severity === "warn") { headline = o.label.charAt(0).toUpperCase() + o.label.slice(1); detail = safe(o.detail, 240); }
  else if (s.coordination.state === "active" && s.coordination.role === "holder") { headline = tr("Ready: this workspace is active"); const pv = policyView(st); detail = pv.state === "ready" ? tr("MCP clients can use this workspace. Permission mode: {0}. {1}", pv.label, pv.meaning) : tr("MCP clients can use this workspace; what still asks you first depends on the permission mode."); }
  else if (s.coordination.state === "active") { headline = tr("Ready, but another window is active"); detail = safe(o.detail, 240); }
  else { headline = tr("Ready, but no workspace is active"); detail = safe(o.detail, 240); }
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
    : unknown ? tr("The outcome is unknown. CodeMCP cannot stop it; check it yourself, then reconcile the workspace.")
    : o.owner === "user" ? tr("This is your own session. CodeMCP only noticed it and never stops it.")
    : o.stopDisabledReason ? safe(o.stopDisabledReason, 160)
    : tr("CodeMCP cannot stop this.");
  const tool = plain(o.tool, 40);
  const summary = plain(redactReport(o.summary), 4096);
  const row: OperationRow = {
    id: plain(o.id, 80),
    kind: o.kind,
    kindLabel: kindLabel(o.kind),
    title: summary === "" || summary === tool ? tool : summary.startsWith(tool) ? summary : `${tool}: ${summary}`,
    caller: safe(o.principal, 40) || tr("unknown"),
    ingress: ingressLabel(o.ingress),
    state: o.state,
    stateLabel: stateLabel(o.state),
    tone: look.tone,
    icon: look.icon,
    duration: span(terminal ? o.durationMs : Math.max(o.durationMs, now - o.startedAt), !terminal),
    cancellation: requested ? (o.state === "terminating" ? tr("Stopping, not yet confirmed") : tr("Stop requested, not yet confirmed"))
      : o.state === "cancelled" ? (confirmed ? tr("Stopped, confirmed") : tr("Stopped, not confirmed"))
      : unknown ? tr("Not confirmed: check it yourself")
      : terminal ? tr("Not needed") : tr("None requested"),
    confirmation: confirmed ? tr("Confirmed") : requested ? tr("Requested only") : unknown || (terminal && o.state !== "reconciled") ? tr("Unconfirmed") : o.state === "reconciled" ? tr("Reconciled by you") : tr("Not applicable"),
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
  if (o.output) row.output = o.output.state === "failed" ? tr("Could not be stored") : o.output.state === "writing" ? tr("Being stored ({0} KiB so far)", Math.round(o.output.bytes / 1024)) : tr("{0} KiB stored{1}; the caller reads it with artifact_read", Math.round(o.output.bytes / 1024), o.output.capped ? tr(", cut at the per-output limit") : "");
  return row;
}

/** What the Operations page, the Overview and the sidebar all read for operations. */
export function operationsView(st: UiState): OperationsView {
  if (!attached(st.snapshot)) return { state: "unavailable", reason: tr("This window is not attached to the gateway, so operations cannot be listed. Nothing is assumed to be idle.") };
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
  if (!attached(st.snapshot)) return { state: "unavailable", reason: tr("This window is not attached to the gateway, so the permission mode is not known. Nothing is assumed.") };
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
export const modeWords = (v: PolicyView): string => (v.state === "ready" ? v.label : v.state === "loading" ? tr("Checking…") : tr("Unknown"));

export function nextAction(st: UiState): Button | undefined {
  return readiness(st).attention[0]?.actions[0];
}