// What the Managed agents page and the sidebar say about managed agents, as plain data derived from the gateway's `managed.*` and
// `agents.managed.*` answers. A managed agent works on its own in ChatGPT; it is never merged with Chat Tasks (where the person
// sends each prompt) and is labelled "managed (autonomous)" wherever it is listed. Nothing is "Ready" unless the gateway said
// ready and every readiness item passed. The canonical result (what the child reported) and the last visible ChatGPT reply
// (untrusted page text) are separate blocks, and neither is ever interpreted: everything here is neutralised plain text.
import { tr } from "../../i18n.js";
import { visible } from "../approval-detail.js";
import { isTerminal, canCancel, childAttested, managedExplainer, managedTerms, PAGE_LIMIT, READINESS_LABELS, READINESS_ORDER, resultStatusWord, STATE_INFO, untrustedReplyNote, firstProblem, type ManagedAgent, type ManagedStatus } from "../managed.js";
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import { scopeInfo } from "../oauth.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, Item, Tone } from "./blocks.js";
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
  if (!s.enabled) return fixed(tr("Not enabled"), "neutral", "circle-outline");
  const problem = s.storageError !== undefined ? tr("managed agent storage has a problem") : firstProblem(s);
  if (problem !== undefined || !s.ready) return fixed(tr("Not ready: {0}", problem ?? tr("the gateway has not verified every check")), s.storageError !== undefined ? "error" : "warn", s.storageError !== undefined ? "error" : "warning");
  return fixed(tr("Ready"), "ok", "pass-filled");
}

export function managedView(st: UiState): ManagedView {
  if (!attached(st)) return { state: "unknown", badge: fixed(tr("Unknown (gateway not attached)"), "neutral", "question"), running: 0 };
  const s = st.managed;
  if (!s) return { state: "unknown", badge: st.managedError ? fixed(tr("Unavailable"), "warn", "warning") : fixed(tr("Checking…"), "neutral", "sync"), running: 0 };
  return { state: "known", badge: managedBadge(s), status: s, running: s.agents.running };
}

/** The sidebar's Workspace row: only once the gateway has reported the managed agents state. */
export function managedRow(st: UiState): { description: string; tooltip: string; tone: Tone; icon: string } | undefined {
  const v = managedView(st);
  if (v.status === undefined) return undefined;
  const s = v.status;
  const running = s.enabled ? (s.agents.running === 0 ? tr("none running") : tr("{0} running", s.agents.running)) : "";
  const queued = s.enabled && s.agents.queued > 0 ? tr("{0} queued", s.agents.queued) : "";
  const description = [v.badge.label, running, queued].filter(Boolean).join(" · ");
  const tooltip = [tr("Managed agents: {0}.", v.badge.label), s.enabled ? tr("{0} running, {1} queued, {2} in total.", s.agents.running, s.agents.queued, s.agents.total) : "", tr("They work on their own in ChatGPT; you do not send their prompts.")].filter(Boolean).join(" ");
  return { description, tooltip, tone: v.badge.tone, icon: v.badge.tone === "ok" ? (s.agents.running > 0 ? "sync" : "robot") : v.badge.icon };
}

// ------------------------------------------------------------------------------------------------ setup

function setup(st: UiState, s: ManagedStatus, forms: Forms): Block[] {
  const v = managedView(st);
  const blocks: Block[] = [{ t: "heading", text: tr("Setup"), level: 2 }];
  blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: tr("Managed agents: {0}", v.badge.label), ...(s.enabled ? {} : { text: tr("Off. Nothing is automated until you turn it on and accept the terms.") }) });
  if (s.storageError !== undefined) blocks.push({ t: "banner", tone: "error", icon: "error", title: tr("Managed agent storage has a problem"), text: plain(s.storageError, 300) });
  if (s.storageReset !== undefined) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Earlier managed agents were reset"), text: plain(s.storageReset, 300) });
  const labels = READINESS_LABELS(s.config);
  blocks.push({ t: "grid", label: tr("Readiness checklist"), head: [tr("Check"), tr("Status"), tr("Details")],
    pagination: false,
    rows: READINESS_ORDER.map((id) => {
      const item = s.readiness.find((r) => r.id === id);
      return { id: `readiness.${id}`, cells: [
        { text: plain(labels[id], 120), strong: true },
        { text: item === undefined ? tr("Not reported") : item.ok ? tr("Passed") : tr("Failed"),
          tone: item === undefined ? "neutral" as const : item.ok ? "ok" as const : "error" as const },
        { text: item !== undefined && !item.ok && item.detail !== "" ? plain(item.detail, 300) : "" },
      ] };
    }) });
  blocks.push({ t: "text", small: true, text: s.lastCheckedMs === null ? tr("The sign-in and connector checks have not run yet. Check readiness opens a Temporary Chat without sending a message.") : tr("Last checked {0}. Check readiness opens a Temporary Chat without sending a message and can take about 30 seconds.", ago(st.now - s.lastCheckedMs)) });
  const form = forms.get("managed.config");
  if (form) blocks.push({ t: "form", form });
  const check: Button = { label: tr("Check readiness"), icon: "beaker", action: "managed.check", ...(s.enabled ? { primary: !s.ready } : { disabledReason: tr("Turn managed agents on first.") }) };
  blocks.push({ t: "buttons", label: tr("Managed agents setup"), items: [
    s.enabled ? { label: tr("Disable"), icon: "debug-stop", action: "managed.disable" } : { label: tr("Enable"), icon: "play", action: "managed.enable", primary: true },
    check,
  ] });
  if (!s.enabled) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Before you turn it on"), text: managedTerms() });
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
    tr("Attempt {0} · turn {1}", a.attempt, a.turn),
    a.lastCompletedResponseMs === null ? tr("No completed response yet") : tr("Last completed response {0}", ago(st.now - a.lastCompletedResponseMs)),
    ...(a.statusReason !== "" ? [tr("Reason: {0}", plain(a.statusReason, 200))] : []),
    ...(a.claimedVia !== null ? [tr("Connected through: {0}", ingressLabel(a.claimedVia.via))] : []),
    ...(a.parentId !== null ? [tr("Subagent of {0}", a.parentId)] : []),
  ];
  return {
    id: `managed.${a.id}`,
    title: `${a.depth > 0 ? "↳ " : ""}${agentTitle(a, 4096)}`,
    subtitle: tr("ChatGPT Web · managed (autonomous) · updated {0}", ago(st.now - a.updatedMs)),
    status: stateBadge(a),
    meta,
    selected,
    select: { label: tr("Details"), action: "ui.managed.select", target: a.id },
  };
}

function agentsSection(st: UiState, s: ManagedStatus, selected: string | undefined): Block[] {
  const blocks: Block[] = [{ t: "heading", text: tr("Managed agents (autonomous)"), level: 2 }];
  blocks.push({ t: "text", text: tr("These work on their own in ChatGPT through your connector. You do not send their prompts and they never wait for you.") });
  blocks.push({ t: "banner", tone: "neutral", icon: "comment-discussion", title: tr("Chat tasks are a separate thing"), text: tr("Chat tasks (you send and paste) are listed under Chat Tasks. They are never mixed with managed agents."), actions: [{ label: tr("Open Chat Tasks"), icon: "comment-discussion", route: "agents" }] });
  if (!s.enabled) { blocks.push({ t: "text", small: true, text: tr("Managed agents are off, so there is no list.") }); return blocks; }
  const page = st.managedAgents;
  if (!page) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.managedAgentsError ? "warning" : "sync", title: st.managedAgentsError ? tr("Managed agents unavailable") : tr("Checking…"), ...(st.managedAgentsError ? { text: plain(st.managedAgentsError, 240) } : {}) });
    return blocks;
  }
  // Separate active, queued and remaining states; the remainder is not
  // necessarily completed (it may be failed, stopped or recovering).
  blocks.push({
    t: "chart", kind: "shares", label: tr("Agents"),
    summary: tr("{0} running, {1} queued, {2} in total", s.agents.running, s.agents.queued, s.agents.total),
    items: [
      { label: tr("Running"), value: s.agents.running, tone: "ok" },
      { label: tr("Queued"), value: s.agents.queued, tone: "warn" },
      { label: tr("Not running"), value: Math.max(0, s.agents.total - s.agents.running - s.agents.queued), tone: "neutral" },
    ],
  });
  const ordered = inTreeOrder(page.agents);
  blocks.push({ t: "list", label: tr("Managed agents"), items: ordered.map((a) => agentItem(a, st, a.id === selected)), empty: { title: tr("No managed agent has run yet"), text: tr("An MCP client starts one with agent_spawn using the chatgpt-web provider and unattended automation. It appears here.") } });
  blocks.push({ t: "text", small: true, text: page.total === 0 ? tr("No agents.") : `${tr("Showing {0} of {1}.", page.agents.length, page.total)}${page.total > PAGE_LIMIT ? ` ${tr("Older agents are not listed.")}` : ""}${page.dropped > 0 ? ` ${tr("{0} could not be read and are not shown.", page.dropped)}` : ""}` });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ details

function scopesText(a: ManagedAgent): string {
  return a.scopes.length === 0 ? tr("No permissions") : a.scopes.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? ` ${tr("(high risk)")}` : ""}`).join(", ");
}

function resultBlocks(a: ManagedAgent): Block[] {
  const blocks: Block[] = [{ t: "heading", text: tr("Result (reported by the child agent)"), level: 3 }];
  const r = a.result;
  if (r === null) {
    blocks.push({ t: "text", text: isTerminal(a.state) ? tr("The agent ended without reporting a result.") : tr("No result has been reported yet.") });
  } else {
    blocks.push({ t: "text", small: true, text: r.provenance === "child-attested" ? childAttested() : tr("Provenance: {0}. CodeMCP has not verified this result.", shown(r.provenance, 64)) });
    blocks.push({ t: "facts", items: [
      { k: tr("Status"), v: resultStatusWord(r.status) ?? shown(r.status, 32) },
      { k: tr("Summary"), v: r.summary !== "" ? plain(r.summary, 500) : tr("None") },
      { k: tr("Turn and attempt"), v: tr("Turn {0}, attempt {1}", r.turn, r.attempt) },
    ] });
    const body = clip(r.resultMarkdown !== "" ? r.resultMarkdown : r.summary, MAX_SHOWN_RESULT);
    blocks.push({ t: "pre", label: tr("Result"), text: body.text });
    if (body.cut) blocks.push({ t: "text", small: true, text: tr("Showing the first {0} characters. Copy result copies all of it.", MAX_SHOWN_RESULT.toLocaleString("en-US")) });
  }
  if (a.resultHistory.length > 1) blocks.push({ t: "text", small: true, text: a.resultHistory.length === 2 ? tr("1 earlier result from earlier turns is kept by the gateway.") : tr("{0} earlier results from earlier turns are kept by the gateway.", a.resultHistory.length - 1) });
  return blocks;
}

function detail(a: ManagedAgent, st: UiState): Block[] {
  const info = STATE_INFO[a.state];
  const b: Block[] = [{ t: "heading", text: agentTitle(a, Number.MAX_SAFE_INTEGER), level: 3 }];
  b.push({ t: "banner", tone: info.tone, icon: info.icon, title: info.label, text: `${info.meaning}${a.statusReason !== "" ? ` ${tr("Reason: {0}", plain(a.statusReason, 240))}` : ""}` });
  b.push({ t: "facts", items: [
    { k: tr("Kind"), v: tr("Managed agent (autonomous), ChatGPT Web") },
    { k: tr("Agent id"), v: a.id },
    ...(a.parentId !== null ? [{ k: tr("Subagent of"), v: a.parentId }] : []),
    { k: tr("Attempt and turn"), v: tr("Attempt {0}, turn {1}", a.attempt, a.turn) },
    { k: tr("Permissions"), v: scopesText(a) },
    { k: tr("Connected through"), v: a.claimedVia !== null ? `${ingressLabel(a.claimedVia.via)} (${ago(st.now - a.claimedVia.atMs)})` : tr("Has not connected yet") },
    { k: tr("Last completed response"), v: a.lastCompletedResponseMs === null ? tr("None yet") : ago(st.now - a.lastCompletedResponseMs) },
    { k: tr("Started"), v: ago(st.now - a.createdMs) },
    { k: tr("Updated"), v: ago(st.now - a.updatedMs) },
  ] });
  b.push({ t: "heading", text: tr("Progress"), level: 3 });
  b.push({ t: "facts", items: [{ k: tr("Checkpoint"), v: a.progress.hasCheckpoint ? tr("Saved") : tr("None yet") }, { k: tr("Journal"), v: a.journal.facts === 1 ? tr("1 fact recorded") : tr("{0} facts recorded", a.journal.facts) }] });
  b.push(a.progress.reasoning.length > 0
    ? { t: "steps", label: tr("Latest progress lines from the agent"), items: a.progress.reasoning.map((l) => shown(l, 300)), bullets: true }
    : { t: "text", small: true, text: tr("The agent has not reported progress lines.") });
  if (a.journal.recent.length > 0) b.push({ t: "steps", label: tr("Recent journal facts"), items: a.journal.recent.map((f) => `${shown(f.kind, 32)}: ${shown(f.text, 300)}`), bullets: true });
  if (a.events.length > 0) b.push({ t: "disclosure", summary: tr("Events"), blocks: [{ t: "steps", label: tr("Events"), items: a.events.map((e) => `${ago(st.now - e.atMs)}: ${shown(e.note, 200)}`), bullets: true }] });
  b.push(...resultBlocks(a));
  const reply = a.lastVisibleReply;
  const replyText = reply === null ? undefined : clip(reply.text, MAX_SHOWN_REPLY);
  b.push({ t: "disclosure", summary: tr("Last visible ChatGPT reply (untrusted, not the result)"), blocks: [
    { t: "text", small: true, tone: "warn", text: untrustedReplyNote() },
    reply === null || replyText === undefined ? { t: "text", small: true, text: tr("No reply has been read from the page.") } : { t: "pre", label: tr("Last visible ChatGPT reply"), text: replyText.text },
  ] });
  const actions: Button[] = [
    ...(canCancel(a.state) ? [{ label: tr("Cancel agent"), icon: "stop-circle", action: "managed.cancel" as const, target: a.id, danger: true }] : []),
    ...(a.result !== null ? [{ label: tr("Copy result"), icon: "copy", action: "managed.copyResult" as const, target: a.id }] : []),
    { label: tr("Open in Operations"), icon: "pulse", route: "operations" as const },
  ];
  b.push({ t: "buttons", label: tr("Managed agent actions"), items: actions });
  return b;
}

export function managedBlocks(st: UiState, selected: string | undefined, forms: Forms = new Map()): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: tr("Managed agents work on their own"), text: managedExplainer() }];
  const v = managedView(st);
  const s = v.status;
  if (!s) {
    blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: tr("Managed agents: {0}", v.badge.label), ...(st.managedError ? { text: plain(st.managedError, 240) } : {}), actions: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  blocks.push(...setup(st, s, forms));
  const entries = st.managedAgents?.agents ?? [];
  const effectiveSelection = selected ?? inTreeOrder(entries)[0]?.id;
  const section = agentsSection(st, s, effectiveSelection);
  const listAt = section.findIndex((b) => b.t === "list" && b.label === tr("Managed agents"));
  if (listAt < 0) return [...blocks, ...section];
  blocks.push(...section.slice(0, listAt));
  const list = entries;
  const chosen = effectiveSelection === undefined ? undefined : (st.managedDetail?.id === effectiveSelection ? st.managedDetail : list.find((a) => a.id === effectiveSelection));
  const details: Block[] = [];
  if (selected !== undefined && chosen === undefined && s.enabled) details.push({ t: "banner", tone: st.managedDetailError ? "warn" : "neutral", icon: st.managedDetailError ? "warning" : "sync", title: st.managedDetailError ? tr("Details unavailable") : tr("Loading details…"), ...(st.managedDetailError ? { text: plain(st.managedDetailError, 240) } : {}) });
  if (chosen) details.push(...detail(chosen, st));
  blocks.push({ t: "split", label: tr("Managed agents"), primary: section.slice(listAt), detail: details });
  return blocks;
}