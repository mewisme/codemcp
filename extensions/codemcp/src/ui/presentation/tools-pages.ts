// Tools & data: Activity, Reviews, Changes, Capabilities, Skills and Memory.
import { elapsed, redactReport, type UiState } from "../models.js";
import { t } from "../../i18n.js";
import { type Button, type Route } from "./actions.js";
import { plain, ago, truncate, folderFact } from "./copy.js";
import { type Badge, type Block, type Item, type Row, type Tone } from "./blocks.js";
import { operationsView } from "./selectors.js";
import { traceExplorer } from "./activity-page.js";
import { MAX_ROWS } from "./common.js";
import { titleOf } from "./titles.js";
import { changeWire } from "./wire-ids.js";

/** The sections of "Tools & data": one menu entry opens the first, tabs on each page switch between them. */
const MORE: Route[] = ["tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory"];

const tabs = (route: Route, actions?: Button[]): Block => ({ t: "tabs", label: t("presentation.pages.tools_and_data"), items: MORE.map((r) => ({ label: titleOf(r), route: r, active: r === route })), ...(actions ? { actions } : {}) });
const unavailable = (what: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.unavailable", { what }), text: why ? plain(redactReport(why), 200) : t("presentation.pages.the_host_has_not_answered_yet") });

export function activity(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.activity"), ...traceExplorer(st)];
  const pend = st.approvals.pending;
  if (pend.length > 0) blocks.push({ t: "heading", text: t("presentation.pages.approval_queue"), level: 2 }, { t: "rows", label: t("presentation.pages.approval_queue"), items: pend.map((p, i): Row => ({ id: `pending.${i}`, icon: "bell", title: plain(p.tool, 60), text: t("presentation.pages_core.value_waiting_waiting", { value: plain(p.principal, 40), waiting: elapsed(st.now - p.sinceUnixMs) }), status: { label: t("common.waiting_for_you"), tone: "warn", icon: "bell" } })) });
  if (st.approvals.history.length > 0) blocks.push({ t: "disclosure", summary: t("presentation.pages.recent_decisions_in_this_window"), blocks: [{ t: "rows", label: t("presentation.pages.recent_approvals"), items: st.approvals.history.slice(0, 30).map((h, i): Row => {
    const allowed = h.result === "allowOnce" || h.result === "allowSession";
    return { id: `decided.${i}`, lead: new Date(h.atUnixMs).toLocaleTimeString(), title: plain(h.tool, 40), text: plain(h.principal, 40), status: { label: h.result, icon: allowed ? "pass" : h.result === "expired" ? "clock" : "circle-slash", tone: allowed ? "ok" : "warn" } };
  }) }] });
  return blocks;
}

export function reviews(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.reviews")];
  const w = st.work;
  if (!w) return [...blocks, unavailable(t("presentation.pages.reviews_and_experiments"), st.workError)];
  const items: Item[] = [];
  for (const r of w.reviews) {
    const blocking = (r.counts["P0"] ?? 0) + (r.counts["P1"] ?? 0) > 0;
    items.push({ id: `review.${r.id}`, title: t("presentation.pages.review_review", { review: plain(r.id, 30) }), subtitle: plain(r.description, 120), status: { label: blocking ? t("presentation.pages.has_blocking_findings") : t("presentation.pages.no_blocking_findings"), tone: blocking ? "error" : "ok", icon: blocking ? "error" : "pass" }, meta: [r.mode === "static-only" ? t("presentation.pages.static_checks_only_no_model_reviewed") : t("presentation.pages.reviewer_agents_started_collected_failed", { started: r.reviewers.started, collected: r.reviewers.collected, failed: r.reviewers.failed }), ["P0", "P1", "P2", "P3"].map((s) => `${s}: ${r.counts[s] ?? 0}`).join("  ")] });
  }
  for (const e of w.experiments) {
    items.push({ id: `experiment.${e.id}`, title: `${plain(e.name, 40)} (${plain(e.id, 20)})`, subtitle: e.metric.direction === "min" ? t("presentation.pages.lower_is_better", { value: plain(e.metric.name, 40) }) : t("presentation.pages.higher_is_better", { value: plain(e.metric.name, 40) }), status: { label: t("presentation.pages.experiment"), tone: "neutral", icon: "beaker" }, meta: e.labels.map((l) => (l.median !== null ? t("presentation.pages.measured_median", { value: plain(l.label, 30), state: l.state, measured: l.measured, expected: l.expected, median: Number(l.median.toPrecision(4)) }) : t("presentation.pages.measured", { value: plain(l.label, 30), state: l.state, measured: l.measured, expected: l.expected }))) });
  }
  blocks.push({ t: "list", label: t("presentation.pages.reviews_and_experiments"), items, empty: { title: t("presentation.pages.no_reviews_or_experiments"), text: t("presentation.pages.mcp_clients_start_them_they_are") } });
  return blocks;
}

const EVIDENCE: Record<string, Badge> = {
  verified: { label: t("presentation.pages.verified_edit"), tone: "ok", icon: "verified" },
  observed: { label: t("presentation.pages.not_confirmed"), tone: "warn", icon: "question" },
};

export function changes(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.changes")];
  const c = st.changes;
  if (!c) return [...blocks, unavailable(t("presentation.activity_page.changes"), st.changesError)];
  blocks.push({ t: "text", small: true, text: t("presentation.pages.edits_codemcp_applied_for_a_caller") });
  blocks.push({ t: "facts", items: [
    { k: t("presentation.pages.recorded_edits"), v: String(c.records) },
    { k: t("presentation.pages.files_tracked_line_by_line"), v: String(c.trackedFiles) },
    { k: t("presentation.pages.lines_tracked"), v: String(c.trackedLines) },
  ] });
  blocks.push({ t: "heading", text: t("presentation.pages.recent_edits"), level: 2 });
  // One row per changed file, so every listed file keeps its own comparison.
  const recent: Row[] = c.recent.slice(0, MAX_ROWS).flatMap((r): Row[] => {
    const who = r.agentId !== undefined ? t("presentation.pages.managed_agent", { value: plain(r.caller, 40), agent: plain(r.agentId, 30) }) : plain(r.caller, 40);
    const evidence = r.state === "partial"
      ? { label: t("presentation.pages.partly_applied"), tone: "error" as const, icon: "error" }
      : (EVIDENCE[r.evidence] ?? EVIDENCE["observed"]!);
    const listed = r.files.slice(0, 8);
    const hidden = r.files.length - listed.length + (r.filesOmitted ?? 0);
    const about = [plain(r.tool, 40), who, ago(st.now - r.at)];
    const more = hidden > 0 ? [t("presentation.pages.more_files_not_listed", { count: hidden })] : [];
    if (listed.length === 0) return [{ id: `change.${r.id}`, icon: "diff", title: plain(r.tool, 40), text: [...about, ...more].join(" · "), status: evidence }];
    return listed.map((f, i): Row => ({
      id: `change.${r.id}.${i}`,
      icon: "file",
      title: plain(f.path, 120),
      text: [...folderFact(c.roots, f.root), `+${f.added} −${f.removed}`, ...about, ...(f.dirty === true ? [t("presentation.pages.unsaved_in_the_editor")] : []), ...(f.tracked ? [] : [t("presentation.pages.lines_not_tracked")]), ...(i === listed.length - 1 ? more : [])].join(" · "),
      status: evidence,
      ...(f.kind === "modify" || f.kind === "create" ? { button: { label: t("presentation.pages.show_diff"), icon: "diff", iconOnly: true, action: "change.diff" as const, target: changeWire(f) } } : {}),
    }));
  });
  blocks.push({ t: "rows", label: t("presentation.pages.recent_edits"), items: recent, empty: { title: t("presentation.pages.no_recorded_edits"), text: t("presentation.pages.nothing_has_been_edited_through_codemcp") } });
  blocks.push({ t: "heading", text: t("presentation.pages.commit_drafts"), level: 2 });
  blocks.push({
    t: "rows", label: t("presentation.pages.commit_drafts"),
    items: c.drafts.map((d): Row => ({
      id: `draft.${d.id}`,
      icon: "git-commit",
      title: t("presentation.pages.draft_draft", { draft: plain(d.id, 40) }),
      text: [...folderFact(c.roots, d.root), d.agent ? t("presentation.pages.managed_agent", { value: plain(d.caller, 40), agent: plain(d.agent.agentId, 30) }) : plain(d.caller, 40), `${t("presentation.pages.expires_in")} ${elapsed(d.expiresInMs)}`, t("presentation.pages.hunks_own_another_caller_s_to", { own: d.own, other: d.other, review: d.review, unattributed: d.unattributed })].join(" · "),
      status: { label: t("presentation.pages.of_file_s_selected", { selectedFiles: d.selectedFiles, files: d.files }), tone: d.selectedFiles > 0 ? "ok" : "neutral", icon: d.selectedFiles > 0 ? "checklist" : "circle-outline" },
    })),
    empty: { title: t("presentation.pages.no_drafts"), text: t("presentation.pages.a_caller_makes_a_draft_to") },
  });
  return blocks;
}

const CAP_TONE: Record<string, Tone> = { available: "ok", degraded: "warn", unavailable: "error", disabled: "neutral" };
const CAP_ICON: Record<string, string> = { available: "pass", degraded: "warning", unavailable: "error", disabled: "circle-slash" };
/** Capabilities by group: state and explanation are visible without opening anything. */
export function capabilities(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.capabilities")];
  const groups = new Map<string, Row[]>();
  const add = (group: string, id: string, label: string,
    state: "available" | "degraded" | "unavailable" | "disabled",
    source: string, reason?: string): void => {
    const rows = groups.get(group) ?? [];
    groups.set(group, rows);
    rows.push({ id: `cap.${id}`, title: label,
      text: reason ? `${source} · ${plain(redactReport(reason), 240)}` : source,
      status: { label: state === "available" ? t("common.available") : state === "degraded" ? t("presentation.pages.degraded") : state === "disabled" ? t("common.off") : t("common.unavailable"), tone: CAP_TONE[state]!, icon: CAP_ICON[state]! },
    });
  };
  const i = st.info;
  if (i) {
    add(t("presentation.connections_page.connections"), "conn.local", t("presentation.pages.local_mcp_http"), i.bindAddress === null ? "disabled" : "available",
      t("presentation.pages.gateway"), i.bindAddress === null ? t("presentation.pages.off_no_listening_socket_2") : t("presentation.pages.loopback_only_2"));
    i.transports.forEach((item) => add(t("presentation.connections_page.connections"), `conn.${item}`, plain(item, 40), "available", t("presentation.pages.gateway")));
    add(t("presentation.pages.tools"), "tools.count", t("presentation.pages.mcp_tools", { toolCount: i.toolCount }), "available", t("presentation.pages.gateway"), t("presentation.pages.each_call_is_checked_against_the"));
  }
  const oa = st.oauth;
  if (oa) add(t("presentation.pages.authentication"), "auth.oauth", t("presentation.pages.oauth_for_mcp_clients"),
    oa.enabled ? (oa.state === "ready" ? "available" : "degraded") : "disabled",
    t("presentation.pages.gateway"), oa.enabled ? undefined : t("presentation.pages.off"));
  const cap = st.capabilities;
  if (cap) for (const r of cap.rows) add(t("presentation.pages.runtime_features"), r.id, plain(r.label, 80), r.state,
    r.source === "native-module" ? t("presentation.pages.native_module") : r.source === "editor" ? t("presentation.pages.editor") : t("presentation.pages.workspace_host"), r.reason);
  const m = st.managed;
  if (m) add(t("presentation.managed_page.agents"), "agents.managed", t("common.managed_agents"),
    m.enabled ? (m.ready ? "available" : "degraded") : "disabled", t("presentation.pages.gateway"),
    m.enabled ? (m.ready ? undefined : t("presentation.pages.not_ready_see_the_managed_agents")) : t("presentation.pages.off"));
  const o = operationsView(st);
  if (o.state === "ready") add(t("common.operations"), "ops.registry", t("presentation.pages.operations_registry"),
    "available", t("presentation.pages.gateway"), t("common.running_running", { running: o.running }));

  blocks.push({ t: "text", small: true,
    text: t("presentation.pages.listed_capabilities_do_not_grant_access") });
  if (groups.size === 0) blocks.push({ t: "rows", label: t("presentation.pages.runtime_features"), items: [], empty: { title: t("presentation.pages.nothing_to_show"), text: t("presentation.activity_page.the_gateway_has_not_answered_yet") } });
  for (const [group, items] of groups) blocks.push({ t: "heading", text: group, level: 2 }, { t: "rows", label: group, items });
  if (st.capabilitiesError) blocks.push(unavailable(t("presentation.pages.runtime_features"), st.capabilitiesError));
  blocks.push({ t: "disclosure", summary: t("presentation.pages.help_for_models"), open: false, blocks: [
    { t: "text", small: true, text: t("presentation.pages.tool_descriptions_are_short_longer_guides") },
    { t: "buttons", label: t("presentation.pages.help"), items: [{ label: t("presentation.pages.open_a_help_guide"), icon: "book", action: "help.openGuide" }] },
  ] });
  if (cap?.parseCache) {
    const p = cap.parseCache;
    blocks.push({ t: "disclosure", summary: t("presentation.pages.syntax_parse_cache_diagnostics"), blocks: [{ t: "facts", items: [
      { k: t("presentation.pages.requests_answered_from_the_cache"), v: String(p.hits) }, { k: t("presentation.pages.parses"), v: t("presentation.pages.incremental", { parses: p.parses, incremental: p.incremental }) }, { k: t("presentation.pages.entries"), v: String(p.entries) }, { k: t("presentation.pages.estimated_memory"), v: t("common.value_kib", { value: Math.round(p.retainedBytes / 1024) }) }, { k: t("presentation.pages.evictions"), v: String(p.evictions) },
    ] }] });
  }
  return blocks;
}

export function skills(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.skills")];
  if (!st.skills) return [...blocks, unavailable(t("presentation.pages.skills"), st.skillsError)];
  blocks.push({ t: "rows", label: t("presentation.pages.skills"), items: st.skills.list.map((s): Row => ({
    id: `skill.${s.scope}.${s.name}${s.rootName === undefined ? "" : `.${s.root}`}`,
    icon: "book",
    title: plain(s.name, 80),
    text: [plain(s.scope, 50), ...(s.rootName === undefined ? [] : [plain(s.rootName, 64)]), plain(s.description, 220),
      ...(s.userInvocable ? [] : [t("presentation.pages.hidden_from_the_menu")]),
      ...(s.disableModelInvocation ? [t("presentation.pages.manual_only")] : []),
      ...(s.shadows.length ? [t("ui.manage.hides_hides", { hides: s.shadows.map((x) => plain(x, 30)).join(", ") })] : [])].join(" · "),
    status: { label: t("presentation.pages.loaded"), tone: "ok", icon: "pass" },
  })), empty: { title: t("presentation.pages.no_skills_found"), text: t("presentation.pages.codemcp_looks_in_github_skills_claude") } });
  if (st.skills.problems.length > 0) blocks.push({ t: "disclosure", summary: t("presentation.pages.skills_with_problems", { count: st.skills.problems.length }), blocks: [{ t: "rows", label: t("presentation.pages.problem"), items: st.skills.problems.map((p, i): Row => ({
    id: `skill.bad.${i}`,
    icon: "warning",
    title: plain(p.location.split(/[\\/]/).pop() ?? p.location, 80),
    text: `${p.location.startsWith("~/") ? "personal" : "project"} · ${plain(redactReport(p.reason), 220)}`,
    status: { label: t("presentation.pages.problem"), tone: "warn", icon: "warning" },
  })) }] });
  return blocks;
}

export function memory(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.memory", st.memory ? [{ label: t("presentation.pages.manage_memory"), icon: "edit", action: "memory.manage", primary: true }] : undefined)];
  if (!st.memory) return [...blocks, unavailable(t("presentation.pages.memory"), st.memoryError ?? t("presentation.pages.memory_needs_the_native_module")), { t: "buttons", label: t("presentation.pages.memory_actions"), items: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] }];
  blocks.push({ t: "text", small: true, text: t("presentation.pages.memory_is_private_to_this_workspace") });
  blocks.push({ t: "rows", label: t("presentation.pages.memories"), items: st.memory.slice(0, MAX_ROWS).map((m): Row => ({ id: `memory.${m.store === undefined ? "" : `${m.store}.`}${m.id}`, icon: "notebook", title: truncate(plain(m.text, 200), 120), text: `${m.project === undefined ? "" : `${plain(m.project, 40)} · `}${plain(m.kind, 30)} · ${ago(st.now - m.createdAtUnixMs)}`, status: m.verified ? { label: t("presentation.pages.verified_by_you"), tone: "ok", icon: "verified" } : { label: t("presentation.pages.unverified_claim_from", { value: plain(m.source, 30) }), tone: "warn", icon: "question" } })), empty: { title: t("presentation.pages.no_memories"), text: t("presentation.pages.nothing_is_remembered_for_this_workspace") } });
  return blocks;
}
