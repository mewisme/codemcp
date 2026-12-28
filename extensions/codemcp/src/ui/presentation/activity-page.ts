// The Activity & Data explorer: every call CodeMCP mediated, from the gateway's durable trace. It shows what was captured and
// says plainly what was not (withheld, masked, cut, switched off), never an invented "no data". Everything drawn is
// sanitized text; every control is an allowlisted action; clicking a row only selects it. Live state, pause and the stream
// belong to the feed (trace-feed.ts); this file only turns its view into blocks.
import { t } from "../../i18n.js";
import { visible } from "../escape.js";
import type { UiState } from "../models.js";
import { isOpen, STATUS_FILTERS, TRACE_TABS, type Excerpt, type StatusFilter, type TraceCall, type TraceTab, type TraceView } from "../trace-feed.js";
import type { Button } from "./actions.js";
import type { Block, PageHead, Row, Tone } from "./blocks.js";
import { plain, folderFact } from "./copy.js";
import { logOf, openLogButton } from "./logs-blocks.js";
import { clip } from "./subagent-page.js";
import { codeCell, foldLiterals } from "./code-mode.js";
import { changeWire } from "./wire-ids.js";

const SHOWN_EXCERPT = 4096;

export function statusWord(status: string): { text: string; tone: Tone; icon: string } {
  switch (status) {
    case "completed": return { text: t("common.completed"), tone: "ok", icon: "pass" };
    case "failed": return { text: t("common.failed"), tone: "error", icon: "error" };
    case "denied": return { text: t("presentation.activity_page.refused"), tone: "warn", icon: "circle-slash" };
    case "cancelled": return { text: t("common.cancelled"), tone: "neutral", icon: "debug-stop" };
    case "unknown": return { text: t("common.outcome_unknown"), tone: "error", icon: "question" };
    case "awaiting_approval": return { text: t("presentation.activity_page.waiting_for_approval"), tone: "warn", icon: "bell" };
    case "dispatched": case "running": return { text: t("common.running"), tone: "neutral", icon: "sync" };
    case "received": return { text: t("presentation.activity_page.received"), tone: "neutral", icon: "sync" };
    default: return { text: plain(status, 24), tone: "neutral", icon: "question" };
  }
}

export function captureWord(state: string): string {
  switch (state) {
    case "captured": return t("presentation.activity_page.captured");
    case "partially_captured": return t("presentation.activity_page.partly_captured");
    case "redacted": return t("presentation.activity_page.captured_secrets_masked");
    case "omitted_sensitive": return t("presentation.activity_page.withheld_credential_content");
    case "disabled_by_policy": return t("presentation.activity_page.not_captured_capture_is_metadata_only");
    case "unavailable": return t("common.not_available");
    case "capped": return t("presentation.activity_page.cut_at_the_size_limit");
    case "dropped_backpressure": return t("presentation.activity_page.lost_the_recorder_was_busy");
    case "storage_failure": return t("presentation.activity_page.lost_storage_failed");
    case "not_applicable": return t("presentation.activity_page.none_for_this_call");
    default: return plain(state, 40);
  }
}

const bytesWord = (n: number): string => (n < 1024 ? t("presentation.activity_page.value_b", { value: n }) : n < 1024 * 1024 ? t("common.value_kib", { value: Math.round(n / 1024) }) : t("common.value_mib", { value: (n / (1024 * 1024)).toFixed(1) }));
const approvalWord = (a: string | null): string => (a === null || a === "none" ? t("presentation.activity_page.none_needed") : a === "once" ? t("presentation.activity_page.allowed_once") : a === "session" ? t("presentation.activity_page.allowed_for_the_session") : a === "auto" ? t("presentation.activity_page.allowed_by_the_mode") : a === "denied" ? t("presentation.activity_page.denied") : plain(a, 20));
const ingressWord = (i: string): string => (i === "local-http" ? t("presentation.activity_page.local_http") : i === "openai-tunnel" ? t("common.openai_tunnel") : i === "cloudflare-named" ? t("presentation.activity_page.cloudflare_named_tunnel") : i === "cloudflare-quick" ? t("presentation.activity_page.cloudflare_quick_tunnel") : i === "local" ? t("presentation.activity_page.this_editor") : plain(i, 30));
const durationWord = (c: TraceCall): string => (c.durationMs === null ? "-" : c.durationMs < 1000 ? t("common.value_ms", { value: c.durationMs }) : t("common.value_s", { value: (c.durationMs / 1000).toFixed(1) }));
const when = (ms: number): string => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");

function streamLine(trace: TraceView): { text: string; tone: Tone } {
  switch (trace.stream) {
    case "live": return { text: trace.paused ? t("presentation.activity_page.live_display_paused") : t("presentation.activity_page.live"), tone: trace.paused ? "warn" : "ok" };
    case "connecting": return { text: t("common.connecting"), tone: "neutral" };
    case "reconnecting": return { text: t("common.reconnecting"), tone: "warn" };
    case "disconnected": return { text: t("presentation.activity_page.disconnected_showing_what_was_loaded"), tone: "warn" };
    case "unavailable": return { text: t("presentation.activity_page.recording_is_not_available"), tone: "error" };
    case "idle": return { text: t("common.not_connected"), tone: "neutral" };
  }
}

function modeWord(mode: string | undefined): string {
  return mode === "metadata_only" ? t("presentation.activity_page.metadata_only") : mode === "debug" ? t("presentation.activity_page.time_limited_debug_capture") : t("presentation.activity_page.safe_full_trace");
}

function gapText(reason: string): string {
  switch (reason) {
    case "retention": return t("presentation.activity_page.some_events_older_than_the_retention");
    case "cleared": return t("presentation.activity_page.the_history_was_cleared_the_list");
    case "replay_limit": return t("presentation.activity_page.more_events_arrived_while_this_page");
    case "missed_events": return t("presentation.activity_page.some_live_events_did_not_arrive");
    default: return t("presentation.activity_page.the_live_feed_could_not_be");
  }
}

function header(trace: TraceView): Block[] {
  const blocks: Block[] = [];
  const h = trace.health;
  if (trace.stream === "unavailable" || h?.available === false) {
    blocks.push({ t: "banner", tone: "error", icon: "warning", title: t("presentation.activity_page.call_history_is_not_being_recorded"), text: plain(h?.reason ?? trace.error ?? t("presentation.activity_page.the_gateway_s_trace_store_could"), 200) });
    return blocks;
  }
  if (h && h.state === "degraded") blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.activity_page.recording_is_degraded"), text: t("presentation.activity_page.events_were_lost_calls_still_run", { value: h.dropped ?? 0, value2: plain(h.lastError ?? t("presentation.activity_page.the_recorder_was_busy"), 120) }) });
  if (h?.recoveredFromCorruption) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.activity_page.the_history_database_was_damaged"), text: t("presentation.activity_page.it_was_set_aside_and_a") });
  if (trace.gap) blocks.push({ t: "banner", tone: "warn", icon: "info", title: t("presentation.activity_page.history_gap"), text: gapText(trace.gap.reason) });
  if (h?.policy?.mode === "metadata_only") blocks.push({ t: "banner", tone: "neutral", icon: "eye-closed", title: t("presentation.activity_page.capture_is_metadata_only"), text: t("presentation.activity_page.calls_are_listed_but_their_input") });
  if (h?.policy?.mode === "debug") blocks.push({ t: "banner", tone: "warn", icon: "debug", title: t("presentation.activity_page.debug_capture_is_on"), text: h.policy.debugExpiresMs ? t("presentation.activity_page.larger_payloads_are_stored_until_credentials", { until: when(h.policy.debugExpiresMs) }) : t("presentation.activity_page.larger_payloads_are_stored_credentials_are") });
  return blocks;
}

const statusLabel = (f: StatusFilter): string => (f === "all" ? t("presentation.activity_page.all_events") : f === "running" ? t("common.running") : f === "failed" ? t("presentation.activity_page.failed_or_unknown") : f === "denied" ? t("presentation.activity_page.refused") : t("common.completed"));

/** The search, then scope and status, the live state and the two things done with the list on screen. */
function controls(trace: TraceView): Block[] {
  const s = streamLine(trace);
  const count = (f: StatusFilter): number | undefined => (f === "all" ? trace.counts.all : f === "running" ? trace.counts.running : f === "failed" ? trace.counts.failed : f === "denied" ? trace.counts.denied : undefined);
  const pause: Button = trace.paused ? { label: trace.newCount > 0 ? t("presentation.activity_page.resume_new", { newCount: trace.newCount }) : t("presentation.activity_page.resume"), icon: "debug-continue", action: "ui.trace.live", target: "resume", primary: true } : { label: t("presentation.activity_page.pause_display"), icon: "debug-pause", action: "ui.trace.live", target: "pause" };
  return [
    { t: "toolbar", label: t("presentation.activity_page.activity_actions"), search: { label: t("presentation.activity_page.search_calls_tool_caller_operation_agent"), placeholder: t("presentation.activity_page.search_placeholder"), value: trace.text }, pickers: [
      { id: "trace-scope", label: t("presentation.activity_page.scope"), value: trace.scope, action: "ui.trace.scope", options: [{ value: "workspace", label: t("common.this_workspace") }, { value: "all", label: t("presentation.activity_page.all_workspaces") }] },
      { id: "trace-status", label: t("common.status"), value: trace.status, action: "ui.trace.status", options: STATUS_FILTERS.map((f) => { const n = count(f); return { value: f, label: n === undefined ? statusLabel(f) : `${statusLabel(f)} (${n})` }; }) },
    ], status: { label: s.text, tone: s.tone, icon: "pulse" }, buttons: [pause, { label: t("common.export"), icon: "export", action: "trace.export" }] },
  ];
}

/** The ways out of the list, and clearing apart from them; how the recording works is folded away. */
function footer(trace: TraceView): Block[] {
  const h = trace.health;
  const facts: { k: string; v: string }[] = [{ k: t("presentation.activity_page.capture_mode"), v: modeWord(h?.policy?.mode) }];
  if (h?.available !== false && h?.calls !== undefined) facts.push({ k: t("presentation.activity_page.stored"), v: t("presentation.activity_page.calls_calls_value", { calls: h.calls, value: bytesWord((h.indexBytes ?? 0) + (h.payloadBytes ?? 0)) }) });
  if (h?.policy) facts.push({ k: t("presentation.activity_page.kept_for"), v: t("presentation.activity_page.days_at_most_calls", { ttlDays: h.policy.ttlDays, most: h.policy.maxCalls.toLocaleString("en-US") }) });
  return [
    { t: "toolbar", label: t("presentation.activity_page.call_history"), leadButtons: [{ label: t("presentation.activity_page.open_live_log"), icon: "output", action: "audit.open", link: true }], buttons: [{ label: t("presentation.activity_page.clear_history"), icon: "trash", action: "trace.clear", danger: true, link: true }] },
    { t: "disclosure", summary: t("presentation.activity_page.recording_details"), blocks: [{ t: "facts", items: facts }, { t: "text", small: true, text: t("presentation.activity_page.pausing_only_freezes_what_is_drawn") }] },
  ];
}

/** Who made the call, in words: the OAuth client's name when the gateway knows it, else what the principal id stands for. */
export function callerName(c: Pick<TraceCall, "principal" | "clientName">): string {
  if (c.clientName !== null) return c.clientName;
  const p = c.principal;
  if (p === "local-token") return t("presentation.activity_page.caller_local_mcp_token");
  if (p === "local-none") return t("presentation.activity_page.caller_local_mcp_no_authentication");
  if (p === "quick-tunnel") return t("presentation.activity_page.caller_cloudflare_quick_tunnel");
  if (p === "openai-tunnel") return t("presentation.activity_page.caller_openai_secure_tunnel");
  if (p.startsWith("access:")) return p.slice("access:".length);
  if (p.startsWith("oauth:")) return t("presentation.activity_page.caller_oauth_client");
  return p;
}

const two = (n: number): string => String(n).padStart(2, "0");
const clock = (d: Date): string => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;

/** One call as a row: metadata only, never its input or output. */
function rowOf(c: TraceCall, today: boolean, selected: boolean): Row {
  const s = statusWord(c.status);
  const started = new Date(c.startedMs);
  const data = c.input.state === "captured" && c.output.state === "captured" ? t("presentation.activity_page.captured") : c.input.state === "disabled_by_policy" ? t("presentation.activity_page.metadata_only") : c.input.state === "omitted_sensitive" || c.output.state === "omitted_sensitive" ? t("presentation.activity_page.withheld") : c.input.state === "redacted" || c.output.state === "redacted" ? t("presentation.activity_page.masked") : captureWord(isOpen(c) ? c.input.state : c.output.state === "unavailable" ? c.input.state : c.output.state);
  const title = plain(c.tool, 40) + (c.parentOperationId ? t("presentation.activity_page.from_eval") : "");
  return {
    id: c.spanId,
    lead: today ? clock(started) : `${two(started.getMonth() + 1)}-${two(started.getDate())} ${clock(started)}`,
    title,
    text: `${plain(c.agentId ? `${callerName(c)} / ${c.agentId}` : callerName(c), 50)} · ${durationWord(c)} · ${data}`,
    status: { label: s.text, tone: s.tone, icon: s.icon },
    go: { label: title, action: "ui.trace.select", target: c.spanId },
    selected,
  };
}

/** Today's calls under their own label, the rest after them; the order is the feed's. */
function callList(trace: TraceView, now: number): Block[] {
  const label = t("presentation.activity_page.tool_calls");
  if (trace.rows.length === 0) {
    const empty = trace.loaded
      ? (trace.text !== "" || trace.status !== "all" ? { title: t("presentation.activity_page.no_call_matches"), text: t("presentation.activity_page.nothing_in_the_history_matches_this") } : { title: t("presentation.activity_page.no_tool_calls_yet"), text: trace.health?.policy?.mode === "metadata_only" ? t("presentation.activity_page.calls_will_be_listed_here_as") : t("presentation.activity_page.calls_will_appear_here_as_they") })
      : { title: t("common.loading"), text: t("presentation.activity_page.reading_the_history") };
    return [{ t: "rows", label, items: [], empty }];
  }
  const day = new Date(now).toDateString();
  const today: Row[] = [];
  const earlier: Row[] = [];
  for (const c of trace.rows) {
    const isToday = new Date(c.startedMs).toDateString() === day;
    (isToday ? today : earlier).push(rowOf(c, isToday, c.spanId === trace.selected));
  }
  const blocks: Block[] = [];
  if (trace.hasNewer) blocks.push({ t: "buttons", label: t("presentation.activity_page.activity_actions"), items: [{ label: t("presentation.activity_page.show_newest_calls"), icon: "arrow-up", action: "ui.trace.more", target: "newest" }] });
  if (today.length > 0) blocks.push({ t: "heading", text: t("presentation.activity_page.today"), level: 2 }, { t: "rows", label, items: today });
  if (earlier.length > 0) blocks.push({ t: "heading", text: t("presentation.activity_page.earlier"), level: 2 }, { t: "rows", label, items: earlier });
  if (trace.total > trace.rows.length) blocks.push({ t: "text", small: true, text: t("common.showing_of", { count: trace.rows.length, total: trace.total }) });
  if (trace.hasMore) blocks.push({ t: "buttons", label: t("presentation.activity_page.activity_actions"), items: [{ label: t("presentation.activity_page.load_older_calls"), icon: "arrow-down", action: "ui.trace.more", target: "older" }] });
  return blocks;
}

/** A run's result is read further than an ordinary payload, and starts collapsed on screen. */
const SHOWN_RUN = 64 * 1024;

function excerptBlocks(label: string, kind: "input" | "output" | "error", c: TraceCall, ex: Excerpt | undefined, field: { state: string; bytes: number | null }, actions = true): Block[] {
  const blocks: Block[] = [];
  blocks.push({ t: "text", small: true, text: t("common.failure_detail", { failure: label, detail: captureWord(field.state) }) + (ex && ex.redactions > 0 ? t("presentation.activity_page.redactions_masked", { redactions: ex.redactions }) : "") });
  if (ex === undefined) {
    if (field.state === "captured" || field.state === "redacted" || field.state === "capped" || field.state === "partially_captured") blocks.push({ t: "text", small: true, text: t("common.loading") });
    return blocks;
  }
  const shown = clip(ex.text, c.tool === "execute" && kind !== "input" ? SHOWN_RUN : SHOWN_EXCERPT);
  const more = ex.truncated || shown.cut;
  // Copy takes what is stored, not what is drawn.
  blocks.push({ t: "pre", label, text: shown.text, ...(more || shown.text !== ex.text ? { copy: `${c.spanId}:${kind}` } : {}), ...(kind !== "input" ? { collapsible: true } : {}) });
  if (ex.originalBytes > ex.totalBytes) blocks.push({ t: "text", small: true, text: t("presentation.activity_page.stored_of_the_rest_was_cut", { stored: bytesWord(ex.totalBytes), value: bytesWord(ex.originalBytes) }) });
  if (actions) blocks.push({ t: "buttons", label: t("presentation.activity_page.payload_actions"), items: [{ label: more ? t("presentation.activity_page.open_full_text", { value: bytesWord(ex.totalBytes) }) : t("presentation.activity_page.open_in_editor"), icon: "go-to-file", action: "trace.openPayload", target: `${c.spanId}:${kind}` }] });
  return blocks;
}

const LANGUAGES = { js: { id: "javascript", name: "JavaScript" }, ts: { id: "typescript", name: "TypeScript" }, py: { id: "python", name: "Python" } } as const;

/** The code a Code Mode run was given, then what it returned. Nothing is shown as source unless the whole input was stored. */
function sourceBlocks(trace: TraceView, d: NonNullable<TraceView["detail"]>): Block[] {
  const c = d.call;
  const stored = (kind: "input" | "output" | "error") => d.payloads.find((p) => p.kind === kind);
  const ex = trace.excerpts.input;
  const cell = ex === undefined || ex.truncated ? undefined : codeCell(c.tool, ex.text);
  const blocks: Block[] = [{ t: "facts", items: [
    ...(cell ? [{ k: t("presentation.activity_page.runtime"), v: cell.runtime }, { k: t("presentation.activity_page.session"), v: cell.persistent ? plain(cell.session, 64) : t("presentation.activity_page.throw_away_kernel") }] : []),
    { k: t("common.status"), v: t("presentation.activity_page.text_value", { text: statusWord(c.status).text, value: durationWord(c) }) },
    { k: t("presentation.activity_page.reached_codemcp_through"), v: ingressWord(c.ingress) },
    { k: t("presentation.activity_page.input"), v: captureWord(c.input.state) },
    { k: t("presentation.activity_page.output"), v: captureWord(c.output.state) },
  ] }];
  if (cell && ex && (ex.state === "redacted" || ex.redactions > 0)) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.activity_page.secrets_are_masked_in_this_source"), text: t("presentation.activity_page.it_is_the_stored_copy_not") });
  const open: Button[] = [];
  if (cell) open.push({ label: t("presentation.activity_page.open_code"), icon: "go-to-file", action: "trace.openPayload", target: `${c.spanId}:code` });
  if (stored("input")) open.push({ label: t("presentation.activity_page.open_input_json"), icon: "code", action: "trace.openPayload", target: `${c.spanId}:input` });
  if (stored("output")) open.push({ label: t("presentation.activity_page.open_output_json"), icon: "code", action: "trace.openPayload", target: `${c.spanId}:output` });
  if (open.length > 0) blocks.push({ t: "buttons", label: t("presentation.activity_page.payload_actions"), items: open });
  if (cell) {
    const language = LANGUAGES[cell.language];
    const text = visible(cell.code);
    // Masking can remove a delimiter, so a masked copy cannot be scanned with certainty.
    const masked = ex !== undefined && (ex.state === "redacted" || ex.redactions > 0);
    const preview = masked ? { text: cell.code, folded: 0 } : foldLiterals(cell.code, cell.language, (count) => t("presentation.activity_page.characters_folded", { count }));
    blocks.push({ t: "source", label: t("presentation.activity_page.source"), title: language.name, language: language.id, text, folded: preview.folded, ...(preview.folded > 0 ? { preview: visible(preview.text) } : {}), ...(text !== cell.code ? { copy: `${c.spanId}:code` } : {}) });
  } else if (ex === undefined && stored("input")) blocks.push({ t: "text", small: true, text: t("common.loading") });
  else blocks.push({ t: "text", text: t("presentation.activity_page.no_source_is_shown_because_the", { state: captureWord(c.input.state) }) });
  blocks.push({ t: "heading", text: t("presentation.activity_page.result"), level: 2 });
  blocks.push(...excerptBlocks(t("presentation.activity_page.output"), "output", c, trace.excerpts.output, c.output, false));
  if (trace.excerpts.output?.truncated) blocks.push({ t: "text", small: true, text: t("presentation.activity_page.only_the_beginning_is_shown_here") });
  const error = stored("error");
  if (error) blocks.push(...excerptBlocks(t("common.error"), "error", c, trace.excerpts.error, { state: error.state, bytes: null }));
  blocks.push(...childCalls(d));
  return blocks;
}

function childCalls(d: NonNullable<TraceView["detail"]>): Block[] {
  if (d.children.length === 0) return [];
  return [{ t: "list", label: t("presentation.activity_page.calls_made_by_this_call"), items: d.children.slice(0, 50).map((k) => { const ks = statusWord(k.status); return { id: k.spanId, title: plain(k.tool, 50), subtitle: t("presentation.activity_page.text_value", { text: ks.text, value: durationWord(k) }), status: { label: ks.text, tone: ks.tone, icon: ks.icon }, select: { label: t("common.details"), icon: "chevron-right", action: "ui.trace.select" as const, target: k.spanId } }; }) }];
}

function overview(st: UiState, trace: TraceView, d: NonNullable<TraceView["detail"]>): Block[] {
  const c = d.call;
  const s = statusWord(c.status);
  const blocks: Block[] = [];
  blocks.push({ t: "facts", items: [
    { k: t("presentation.activity_page.tool"), v: plain(c.tool, 60) },
    { k: t("common.status"), v: s.text },
    { k: t("presentation.activity_page.result_code"), v: c.outcome === null ? t("presentation.activity_page.not_finished") : c.outcome === "ok" ? t("presentation.activity_page.ok") : plain(c.outcome, 40) },
    { k: t("common.caller"), v: c.principal.startsWith("oauth:") ? `${callerName(c)} (${plain(c.principal, 60)})` : callerName(c) },
    { k: t("presentation.activity_page.reached_codemcp_through"), v: ingressWord(c.ingress) },
    { k: t("presentation.activity_page.category"), v: plain(c.category, 20) },
    { k: t("presentation.activity_page.approval"), v: approvalWord(c.approval) },
    ...(c.mode ? [{ k: t("common.permission_mode"), v: plain(c.mode, 30) }] : []),
    { k: t("common.started"), v: when(c.startedMs) },
    { k: t("presentation.activity_page.duration"), v: durationWord(c) },
    ...(c.operationId ? [{ k: t("presentation.activity_page.operation"), v: plain(c.operationId, 60) }] : [{ k: t("presentation.activity_page.operation"), v: t("presentation.activity_page.none_the_call_was_refused_before") }]),
    ...(c.workspace ? [{ k: t("presentation.activity_page.workspace_generation"), v: c.generation === null ? t("common.unknown_2") : String(c.generation) }] : []),
    ...(c.agentId ? [{ k: t("presentation.pages.subagent"), v: plain(c.agentId, 40) }] : []),
    ...(c.parentOperationId ? [{ k: t("presentation.activity_page.made_by_eval_operation"), v: plain(c.parentOperationId, 60) }] : []),
    ...(c.resourceId ? [{ k: t("common.started"), v: t("presentation.activity_page.this_call_has_ended_what_it", { value: plain(c.resourceId, 60) }) }] : []),
    { k: t("presentation.activity_page.input"), v: captureWord(c.input.state) },
    { k: t("presentation.activity_page.output"), v: captureWord(c.output.state) },
    { k: t("presentation.activity_page.delivery_to_the_ai_client"), v: t("presentation.activity_page.not_observable_codemcp_records_what_it") },
  ] });
  if (c.status === "unknown") blocks.push({ t: "text", tone: "error", text: t("presentation.activity_page.codemcp_lost_track_of_how_this") });
  const actions: Button[] = [];
  const log = c.operationId ? logOf(st.logs?.logs, { id: c.operationId, kind: "call" }) : undefined;
  if (log) actions.push(openLogButton(log));
  const resourceLog = c.resourceId ? logOf(st.logs?.logs, { id: c.resourceId, kind: "process" }) : undefined;
  if (resourceLog && resourceLog.id !== log?.id) actions.push(openLogButton(resourceLog));
  if (c.operationId && (isOpen(c) || c.resourceId)) actions.push({ label: t("ui.operations_flow.open_operations"), icon: "list-flat", route: "operations" });
  if (actions.length > 0) blocks.push({ t: "buttons", label: t("presentation.activity_page.call_actions"), items: actions });
  blocks.push(...childCalls(d));
  void trace;
  return blocks;
}

function changes(st: UiState, d: NonNullable<TraceView["detail"]>): Block[] {
  const c = d.call;
  const blocks: Block[] = [];
  const recs = c.operationId ? (st.changes?.recent ?? []).filter((r) => r.operationId === c.operationId) : [];
  if (recs.length === 0) {
    const text = c.tool === "run_command" || c.tool === "process_start" || c.tool === "execute" || c.tool === "test_run"
      ? t("presentation.activity_page.a_program_can_change_files_outside")
      : st.changes === undefined ? t("presentation.activity_page.change_records_are_loading_or_unavailable") : t("presentation.activity_page.no_change_record_is_kept_for");
    blocks.push({ t: "text", text });
    return blocks;
  }
  for (const r of recs) {
    blocks.push({ t: "list", label: t("presentation.activity_page.changed_files"), items: r.files.slice(0, 50).map((f) => ({ id: `${r.id}:${f.root}:${f.path}`, title: plain(f.path, 100), subtitle: [...folderFact(st.changes?.roots, f.root), t("presentation.activity_page.kind_added_removed_value", { kind: f.kind, added: f.added, removed: f.removed, value: f.verified ? t("presentation.activity_page.verified_on_disk") : f.saved ? t("presentation.activity_page.saved") : t("presentation.activity_page.not_saved") })].join(" · "), actions: [{ label: t("presentation.activity_page.open_comparison"), icon: "git-compare", action: "change.diff" as const, target: changeWire(f) }] })) });
  }
  return blocks;
}

function timeline(d: NonNullable<TraceView["detail"]>): Block[] {
  const word = (ty: string): string => {
    switch (ty) {
      case "call.received": return t("presentation.activity_page.request_received");
      case "call.bound": return t("presentation.activity_page.bound_to_the_active_workspace");
      case "approval.requested": return t("presentation.activity_page.approval_requested");
      case "call.dispatched": return t("presentation.activity_page.dispatched");
      case "call.finished": return t("presentation.activity_page.finished");
      case "call.recovered": return t("presentation.activity_page.recovered_after_a_restart_outcome_unknown");
      default: return plain(ty, 40);
    }
  };
  return [{ t: "timeline", label: t("presentation.activity_page.timeline"), items: d.events.map((e) => { const s = e.status ? statusWord(e.status) : undefined; return { title: word(e.type), time: when(e.atMs), ...(s ? { status: s.text } : {}), tone: s?.tone ?? "neutral", icon: s?.icon ?? "circle-filled" }; }), empty: { title: t("presentation.activity_page.no_events"), text: t("presentation.activity_page.nothing_was_recorded_for_this_call") } }];
}

function artifacts(d: NonNullable<TraceView["detail"]>): Block[] {
  const blocks: Block[] = [];
  if (d.payloads.length === 0) blocks.push({ t: "text", text: t("presentation.activity_page.no_content_is_stored_for_this", { call: `${captureWord(d.call.input.state)} / ${captureWord(d.call.output.state)}` }) });
  blocks.push({ t: "list", label: t("presentation.activity_page.stored_content"), items: d.payloads.map((p) => ({ id: p.kind, title: p.kind === "input" ? t("presentation.activity_page.input") : p.kind === "output" ? t("presentation.activity_page.output") : t("common.error"), subtitle: t("presentation.activity_page.text_value", { text: captureWord(p.state), value: bytesWord(p.bytes) }), actions: [{ label: t("presentation.activity_page.open_in_editor"), icon: "go-to-file", action: "trace.openPayload" as const, target: `${d.call.spanId}:${p.kind}` }] })) });
  blocks.push({ t: "text", small: true, text: t("presentation.activity_page.stored_content_opens_read_only_screenshots") });
  return blocks;
}

function detail(st: UiState, trace: TraceView): Block[] {
  if (trace.detailError !== undefined) return [{ t: "banner", tone: "warn", icon: "warning", title: t("presentation.activity_page.could_not_load_this_call"), text: plain(trace.detailError, 160) }];
  const d = trace.detail;
  if (d === undefined) return [{ t: "text", text: t("common.loading") }];
  const tabLabel = (x: TraceTab): string => x === "source" ? t("presentation.activity_page.source") : x === "overview" ? t("common.overview") : x === "input" ? t("presentation.activity_page.input") : x === "output" ? t("presentation.activity_page.output") : x === "changes" ? t("presentation.activity_page.changes") : x === "timeline" ? t("presentation.activity_page.timeline") : t("presentation.activity_page.artifacts");
  const blocks: Block[] = [
    { t: "filters", tabs: true, label: t("presentation.activity_page.call_details"), items: TRACE_TABS.filter((x) => x !== "source" || d.call.tool === "execute").map((x) => ({ label: tabLabel(x), action: "ui.trace.tab" as const, target: x, active: trace.tab === x })) },
  ];
  switch (trace.tab) {
    case "source": blocks.push(...sourceBlocks(trace, d)); break;
    case "overview": blocks.push(...overview(st, trace, d)); break;
    case "input": blocks.push(...excerptBlocks(t("presentation.activity_page.input"), "input", d.call, trace.excerpts.input, d.call.input), { t: "text", small: true, text: t("presentation.activity_page.this_is_what_the_ai_client") }); break;
    case "output": {
      blocks.push(...excerptBlocks(t("presentation.activity_page.output"), "output", d.call, trace.excerpts.output, d.call.output));
      if (trace.excerpts.error !== undefined || d.payloads.some((p) => p.kind === "error")) blocks.push(...excerptBlocks(t("common.error"), "error", d.call, trace.excerpts.error, { state: d.payloads.find((p) => p.kind === "error")?.state ?? "unavailable", bytes: null }));
      if (trace.live !== undefined) blocks.push({ t: "pre", label: t("presentation.activity_page.live_output"), text: clip(trace.live.text, 16384).text }, { t: "text", small: true, text: trace.live.running ? t("presentation.activity_page.live_output_of_the_command_masked") : t("presentation.activity_page.output_of_the_command_masked_from") });
      blocks.push({ t: "text", small: true, text: t("presentation.activity_page.this_is_the_result_codemcp_returned") });
      break;
    }
    case "changes": blocks.push(...changes(st, d)); break;
    case "timeline": blocks.push(...timeline(d)); break;
    case "artifacts": blocks.push(...artifacts(d)); break;
  }
  return blocks;
}

/** Capture settings belong beside the page title. */
export function activityHead(): PageHead {
  return { buttons: [{ label: t("presentation.activity_page.capture_settings"), icon: "settings-gear", action: "trace.configure" }] };
}

/** The explorer: filters and live controls, the calls as rows, then the live log and clearing. */
export function traceExplorer(st: UiState): Block[] {
  const tunnel = st.trace;
  if (tunnel === undefined) return [{ t: "banner", tone: "neutral", icon: "sync", title: t("presentation.activity_page.call_history"), text: t("presentation.activity_page.the_gateway_has_not_answered_yet") }];
  return [...header(tunnel), ...controls(tunnel), ...(tunnel.stream === "unavailable" ? [] : callList(tunnel, st.now)), ...footer(tunnel)];
}

/** The details tab of one call: its own page; the feed holds the call chosen for it. */
export function traceCallPage(st: UiState): { title: string; blocks: Block[] } {
  const tunnel = st.trace;
  if (tunnel === undefined || tunnel.selected === undefined) return { title: t("presentation.activity_page.tool_calls"), blocks: [{ t: "text", text: t("common.loading") }] };
  return { title: tunnel.detail === undefined ? t("presentation.activity_page.tool_calls") : t("presentation.activity_page.call_call", { call: plain(tunnel.detail.call.tool, 50) }), blocks: detail(st, tunnel) };
}