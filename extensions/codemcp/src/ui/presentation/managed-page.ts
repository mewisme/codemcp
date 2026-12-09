// What the Managed agents page and the sidebar say about managed agents, as plain data derived from the gateway's `managed.*` and
// `agents.managed.*` answers. A managed agent works on its own in ChatGPT; it is never merged with Chat Tasks (where the person
// sends each prompt) and is labelled "managed (autonomous)" wherever it is listed. Nothing is "Ready" unless the gateway said
// ready and every readiness item passed. The canonical result (what the child reported) and the last visible ChatGPT reply
// (untrusted page text) are separate blocks, and neither is ever interpreted: everything here is neutralised plain text.
import { visible } from "../approval-detail.js";
import { isTerminal, canCancel, BROWSER_LABELS, CHILD_ATTESTED, MANAGED_EXPLAINER, MANAGED_TERMS, PAGE_LIMIT, READINESS_LABELS, READINESS_ORDER, RESULT_STATUS_WORDS, STATE_INFO, UNTRUSTED_REPLY_NOTE, firstProblem, type ManagedAgent, type ManagedStatus } from "../managed.js";
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import { scopeInfo } from "../oauth.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Item, Tone } from "./blocks.js";
import { ago, ingressLabel, plain } from "./copy.js";

const attached = (st: UiState): boolean => st.snapshot.companion.state === "connected" && st.snapshot.link.state === "attached";
const fixed = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });

/** The longest result or reply shown on the page; Copy result still copies all of the result. */
export const MAX_SHOWN_RESULT = 50_000;
const MAX_SHOWN_REPLY = 2_000;

/** One agent's title: its summary as one neutralised line, or its id. */
export const agentTitle = (a: ManagedAgent, max = 80): string => (a.summary.trim() !== "" ? shown(a.summary, max) : a.id);

/** Bounded multi-line text that is safe to draw: control and bidirectional characters are escaped, a cut never splits a character. */
export function clip(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text: visible(text), cut: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { text: visible(text.slice(0, end)), cut: true };
}

export interface ManagedView {
  /** `unknown` = the gateway has not said (not attached, not asked yet, unavailable or an unreadable answer). */
  state: "unknown" | "known";
  badge: Badge;
  status?: ManagedStatus;
  running: number;
}

/** The honest badge: "Ready" only when the gateway says ready, every item passed and storage has no error. */
export function managedBadge(s: ManagedStatus): Badge {
  if (!s.enabled) return fixed("Not enabled", "neutral", "circle-outline");
  const problem = s.storageError !== undefined ? "managed agent storage has a problem" : firstProblem(s);
  if (problem !== undefined || !s.ready) return fixed(`Not ready: ${problem ?? "the gateway has not verified every check"}`, s.storageError !== undefined ? "error" : "warn", s.storageError !== undefined ? "error" : "warning");
  return fixed("Ready", "ok", "pass-filled");
}

export function managedView(st: UiState): ManagedView {
  if (!attached(st)) return { state: "unknown", badge: fixed("Unknown (gateway not attached)", "neutral", "question"), running: 0 };
  const s = st.managed;
  if (!s) return { state: "unknown", badge: st.managedError ? fixed("Unavailable", "warn", "warning") : fixed("Checking…", "neutral", "sync"), running: 0 };
  return { state: "known", badge: managedBadge(s), status: s, running: s.agents.running };
}

/** The sidebar's Workspace row: only once the gateway has reported the managed agents state. */
export function managedRow(st: UiState): { description: string; tooltip: string; tone: Tone; icon: string } | undefined {
  const v = managedView(st);
  if (v.status === undefined) return undefined;
  const s = v.status;
  const running = s.enabled ? (s.agents.running === 0 ? "none running" : `${s.agents.running} running`) : "";
  const queued = s.enabled && s.agents.queued > 0 ? `${s.agents.queued} queued` : "";
  const description = [v.badge.label, running, queued].filter(Boolean).join(" · ");
  const tooltip = [`Managed agents: ${v.badge.label}.`, s.enabled ? `${s.agents.running} running, ${s.agents.queued} queued, ${s.agents.total} in total.` : "", "They work on their own in ChatGPT; you do not send their prompts."].filter(Boolean).join(" ");
  return { description, tooltip, tone: v.badge.tone, icon: v.badge.tone === "ok" ? (s.agents.running > 0 ? "sync" : "robot") : v.badge.icon };
}

// ------------------------------------------------------------------------------------------------ setup

function setup(st: UiState, s: ManagedStatus): Block[] {
  const v = managedView(st);
  const blocks: Block[] = [{ t: "heading", text: "Setup", level: 2 }];
  blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: `Managed agents: ${v.badge.label}`, ...(s.enabled ? {} : { text: "Off. Nothing is automated until you turn it on and accept the terms." }) });
  if (s.storageError !== undefined) blocks.push({ t: "banner", tone: "error", icon: "error", title: "Managed agent storage has a problem", text: plain(s.storageError, 300) });
  if (s.storageReset !== undefined) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "Earlier managed agents were reset", text: plain(s.storageReset, 300) });
  const labels = READINESS_LABELS(s.config);
  blocks.push({ t: "list", label: "Readiness checklist", items: READINESS_ORDER.map((id): Item => {
    const item = s.readiness.find((r) => r.id === id);
    const status = item === undefined ? fixed("Not reported", "neutral", "question") : item.ok ? fixed("Passed", "ok", "pass") : fixed("Failed", "error", "error");
    return { id: `readiness.${id}`, title: plain(labels[id], 120), status, ...(item !== undefined && item.detail !== "" ? { text: plain(item.detail, 300) } : {}) };
  }) });
  blocks.push({ t: "text", small: true, text: s.lastCheckedMs === null ? "The sign-in and connector checks have not run yet. Check readiness opens a Temporary Chat without sending a message." : `Last checked ${ago(st.now - s.lastCheckedMs)}. Check readiness opens a Temporary Chat without sending a message and can take about 30 seconds.` });
  const c = s.config;
  blocks.push({ t: "facts", items: [
    { k: "Connector", v: c.connectorName !== "" ? shown(c.connectorName, 80) : "Not set" },
    ...(c.connectorAppId !== "" ? [{ k: "Connector app id", v: shown(c.connectorAppId, 128) }] : []),
    { k: "Browser", v: BROWSER_LABELS[c.adapter].label },
    ...(c.adapter === "installed" ? [{ k: "Chrome profile folder", v: c.userDataDir !== "" ? shown(c.userDataDir, 300) : "Chosen by CodeMCP" }] : []),
    { k: "Agents at once", v: String(c.maxAgents) },
  ] });
  const check: Button = { label: "Check readiness", icon: "beaker", action: "managed.check", ...(s.enabled ? { primary: !s.ready } : { disabledReason: "Turn managed agents on first." }) };
  blocks.push({ t: "buttons", label: "Managed agents setup", items: [
    s.enabled ? { label: "Disable…", icon: "debug-stop", action: "managed.disable" } : { label: "Enable…", icon: "play", action: "managed.enable", primary: true },
    check,
    { label: "Set connector…", icon: "plug", action: "managed.configureConnector" },
    { label: "Choose browser…", icon: "browser", action: "managed.chooseBrowser" },
    { label: "Chrome profile folder…", icon: "folder-opened", action: "managed.setProfile" },
    { label: "Agents at once…", icon: "list-ordered", action: "managed.setMaxAgents" },
  ] });
  if (!s.enabled) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "Before you turn it on", text: MANAGED_TERMS });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ agents

/** Parents first, each followed by its children; a child whose parent is not in the list is shown as a root. */
export function inTreeOrder(agents: readonly ManagedAgent[]): ManagedAgent[] {
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map<string, ManagedAgent[]>();
  for (const a of agents) if (a.parentId !== null && ids.has(a.parentId)) kids.set(a.parentId, [...(kids.get(a.parentId) ?? []), a]);
  const out: ManagedAgent[] = [];
  const seen = new Set<string>();
  const walk = (a: ManagedAgent): void => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    out.push(a);
    for (const k of kids.get(a.id) ?? []) walk(k);
  };
  for (const a of agents) if (a.parentId === null || !ids.has(a.parentId)) walk(a);
  for (const a of agents) walk(a);
  return out;
}

export const stateBadge = (a: ManagedAgent): Badge => { const i = STATE_INFO[a.state]; return fixed(i.label, i.tone, i.icon); };

function agentItem(a: ManagedAgent, st: UiState, selected: boolean): Item {
  const info = STATE_INFO[a.state];
  const meta = [
    info.meaning,
    `Attempt ${a.attempt} · turn ${a.turn}`,
    a.lastCompletedResponseMs === null ? "No completed response yet" : `Last completed response ${ago(st.now - a.lastCompletedResponseMs)}`,
    ...(a.statusReason !== "" ? [`Reason: ${plain(a.statusReason, 200)}`] : []),
    ...(a.claimedVia !== null ? [`Connected through: ${ingressLabel(a.claimedVia.via)}`] : []),
    ...(a.parentId !== null ? [`Subagent of ${a.parentId}`] : []),
  ];
  return {
    id: `managed.${a.id}`,
    title: `${a.depth > 0 ? "↳ " : ""}${agentTitle(a)}`,
    subtitle: `ChatGPT Web · managed (autonomous) · updated ${ago(st.now - a.updatedMs)}`,
    status: stateBadge(a),
    meta,
    selected,
    select: { label: "Details", action: "ui.managed.select", target: a.id },
  };
}

function agentsSection(st: UiState, s: ManagedStatus, selected: string | undefined): Block[] {
  const blocks: Block[] = [{ t: "heading", text: "Managed agents (autonomous)", level: 2 }];
  blocks.push({ t: "text", text: "These work on their own in ChatGPT through your connector. You do not send their prompts and they never wait for you." });
  blocks.push({ t: "banner", tone: "neutral", icon: "comment-discussion", title: "Chat tasks are a separate thing", text: "Chat tasks (you send and paste) are listed under Chat Tasks. They are never mixed with managed agents.", actions: [{ label: "Open Chat Tasks", icon: "comment-discussion", route: "agents" }] });
  if (!s.enabled) { blocks.push({ t: "text", small: true, text: "Managed agents are off, so there is no list." }); return blocks; }
  const page = st.managedAgents;
  if (!page) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.managedAgentsError ? "warning" : "sync", title: st.managedAgentsError ? "Managed agents unavailable" : "Checking…", ...(st.managedAgentsError ? { text: plain(st.managedAgentsError, 240) } : {}) });
    return blocks;
  }
  blocks.push({ t: "facts", items: [{ k: "Agents", v: `${s.agents.running} running, ${s.agents.queued} queued, ${s.agents.total} in total` }] });
  const ordered = inTreeOrder(page.agents);
  blocks.push({ t: "list", label: "Managed agents", items: ordered.map((a) => agentItem(a, st, a.id === selected)), empty: { title: "No managed agent has run yet", text: "An MCP client starts one with agent_spawn using the chatgpt-web provider and unattended automation. It appears here." } });
  blocks.push({ t: "text", small: true, text: page.total === 0 ? "No agents." : `Showing ${page.agents.length} of ${page.total}.${page.total > PAGE_LIMIT ? " Older agents are not listed." : ""}${page.dropped > 0 ? ` ${page.dropped} could not be read and are not shown.` : ""}` });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ details

function scopesText(a: ManagedAgent): string {
  return a.scopes.length === 0 ? "No permissions" : a.scopes.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? " (high risk)" : ""}`).join(", ");
}

function resultBlocks(a: ManagedAgent): Block[] {
  const blocks: Block[] = [{ t: "heading", text: "Result (reported by the child agent)", level: 3 }];
  const r = a.result;
  if (r === null) {
    blocks.push({ t: "text", text: isTerminal(a.state) ? "The agent ended without reporting a result." : "No result has been reported yet." });
  } else {
    blocks.push({ t: "text", small: true, text: r.provenance === "child-attested" ? CHILD_ATTESTED : `Provenance: ${shown(r.provenance, 64)}. CodeMCP has not verified this result.` });
    blocks.push({ t: "facts", items: [
      { k: "Status", v: RESULT_STATUS_WORDS[r.status] ?? shown(r.status, 32) },
      { k: "Summary", v: r.summary !== "" ? plain(r.summary, 500) : "None" },
      { k: "Turn and attempt", v: `Turn ${r.turn}, attempt ${r.attempt}` },
    ] });
    const body = clip(r.resultMarkdown !== "" ? r.resultMarkdown : r.summary, MAX_SHOWN_RESULT);
    blocks.push({ t: "pre", label: "Result", text: body.text });
    if (body.cut) blocks.push({ t: "text", small: true, text: `Showing the first ${MAX_SHOWN_RESULT.toLocaleString("en-US")} characters. Copy result copies all of it.` });
  }
  if (a.resultHistory.length > 1) blocks.push({ t: "text", small: true, text: `${a.resultHistory.length - 1} earlier result${a.resultHistory.length === 2 ? "" : "s"} from earlier turns are kept by the gateway.` });
  return blocks;
}

function detail(a: ManagedAgent, st: UiState): Block[] {
  const info = STATE_INFO[a.state];
  const b: Block[] = [{ t: "heading", text: agentTitle(a), level: 3 }];
  b.push({ t: "banner", tone: info.tone, icon: info.icon, title: info.label, text: `${info.meaning}${a.statusReason !== "" ? ` Reason: ${plain(a.statusReason, 240)}` : ""}` });
  b.push({ t: "facts", items: [
    { k: "Kind", v: "Managed agent (autonomous), ChatGPT Web" },
    { k: "Agent id", v: a.id },
    ...(a.parentId !== null ? [{ k: "Subagent of", v: a.parentId }] : []),
    { k: "Attempt and turn", v: `Attempt ${a.attempt}, turn ${a.turn}` },
    { k: "Permissions", v: scopesText(a) },
    { k: "Connected through", v: a.claimedVia !== null ? `${ingressLabel(a.claimedVia.via)} (${ago(st.now - a.claimedVia.atMs)})` : "Has not connected yet" },
    { k: "Last completed response", v: a.lastCompletedResponseMs === null ? "None yet" : ago(st.now - a.lastCompletedResponseMs) },
    { k: "Started", v: ago(st.now - a.createdMs) },
    { k: "Updated", v: ago(st.now - a.updatedMs) },
  ] });
  b.push({ t: "heading", text: "Progress", level: 3 });
  b.push({ t: "facts", items: [{ k: "Checkpoint", v: a.progress.hasCheckpoint ? "Saved" : "None yet" }, { k: "Journal", v: `${a.journal.facts} fact${a.journal.facts === 1 ? "" : "s"} recorded` }] });
  b.push(a.progress.reasoning.length > 0
    ? { t: "steps", label: "Latest progress lines from the agent", items: a.progress.reasoning.map((l) => shown(l, 300)), bullets: true }
    : { t: "text", small: true, text: "The agent has not reported progress lines." });
  if (a.journal.recent.length > 0) b.push({ t: "steps", label: "Recent journal facts", items: a.journal.recent.map((f) => `${shown(f.kind, 32)}: ${shown(f.text, 300)}`), bullets: true });
  if (a.events.length > 0) b.push({ t: "disclosure", summary: "Events", blocks: [{ t: "steps", label: "Events", items: a.events.map((e) => `${ago(st.now - e.atMs)}: ${shown(e.note, 200)}`), bullets: true }] });
  b.push(...resultBlocks(a));
  const reply = a.lastVisibleReply;
  const replyText = reply === null ? undefined : clip(reply.text, MAX_SHOWN_REPLY);
  b.push({ t: "disclosure", summary: "Last visible ChatGPT reply (untrusted, not the result)", blocks: [
    { t: "text", small: true, tone: "warn", text: UNTRUSTED_REPLY_NOTE },
    reply === null || replyText === undefined ? { t: "text", small: true, text: "No reply has been read from the page." } : { t: "pre", label: "Last visible ChatGPT reply", text: replyText.text },
  ] });
  const actions: Button[] = [
    ...(canCancel(a.state) ? [{ label: "Cancel agent…", icon: "stop-circle", action: "managed.cancel" as const, target: a.id, danger: true }] : []),
    ...(a.result !== null ? [{ label: "Copy result", icon: "copy", action: "managed.copyResult" as const, target: a.id }] : []),
    { label: "Open in Operations", icon: "pulse", route: "operations" as const },
  ];
  b.push({ t: "buttons", label: "Managed agent actions", items: actions });
  return b;
}

export function managedBlocks(st: UiState, selected: string | undefined): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: "Managed agents work on their own", text: MANAGED_EXPLAINER }];
  const v = managedView(st);
  const s = v.status;
  if (!s) {
    blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: `Managed agents: ${v.badge.label}`, ...(st.managedError ? { text: plain(st.managedError, 240) } : {}), actions: [{ label: "Open diagnostics", icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  blocks.push(...setup(st, s));
  blocks.push(...agentsSection(st, s, selected));
  const list = st.managedAgents?.agents ?? [];
  const chosen = selected === undefined ? undefined : (st.managedDetail?.id === selected ? st.managedDetail : list.find((a) => a.id === selected));
  if (selected !== undefined && chosen === undefined && s.enabled) blocks.push({ t: "banner", tone: st.managedDetailError ? "warn" : "neutral", icon: st.managedDetailError ? "warning" : "sync", title: st.managedDetailError ? "Details unavailable" : "Loading details…", ...(st.managedDetailError ? { text: plain(st.managedDetailError, 240) } : {}) });
  if (chosen) blocks.push(...detail(chosen, st));
  return blocks;
}

