// The Activity & Data explorer: every call CodeMCP mediated, from the gateway's durable trace. It shows what was captured and
// says plainly what was not (withheld, masked, cut, switched off), never an invented "no data". Everything drawn is
// sanitized text; every control is an allowlisted action; clicking a row only selects it. Live state, pause and the stream
// belong to the feed (trace-feed.ts); this file only turns its view into blocks.
import { tr } from "../../i18n.js";
import type { UiState } from "../models.js";
import { isOpen, STATUS_FILTERS, TRACE_TABS, type Excerpt, type StatusFilter, type TraceCall, type TraceTab, type TraceView } from "../trace-feed.js";
import type { Button } from "./actions.js";
import type { Block, Cell, GridRow, Tone } from "./blocks.js";
import { agoBare, plain } from "./copy.js";
import { logOf, openLogButton } from "./logs-blocks.js";
import { clip } from "./managed-page.js";

const SHOWN_EXCERPT = 4096;

export function statusWord(status: string): { text: string; tone: Tone; icon: string } {
  switch (status) {
    case "completed": return { text: tr("Completed"), tone: "ok", icon: "pass" };
    case "failed": return { text: tr("Failed"), tone: "error", icon: "error" };
    case "denied": return { text: tr("Refused"), tone: "warn", icon: "circle-slash" };
    case "cancelled": return { text: tr("Cancelled"), tone: "neutral", icon: "debug-stop" };
    case "unknown": return { text: tr("Outcome unknown"), tone: "error", icon: "question" };
    case "awaiting_approval": return { text: tr("Waiting for approval"), tone: "warn", icon: "bell" };
    case "dispatched": case "running": return { text: tr("Running"), tone: "neutral", icon: "sync" };
    case "received": return { text: tr("Received"), tone: "neutral", icon: "sync" };
    default: return { text: plain(status, 24), tone: "neutral", icon: "question" };
  }
}

export function captureWord(state: string): string {
  switch (state) {
    case "captured": return tr("Captured");
    case "partially_captured": return tr("Partly captured");
    case "redacted": return tr("Captured, secrets masked");
    case "omitted_sensitive": return tr("Withheld: credential content");
    case "disabled_by_policy": return tr("Not captured: capture is metadata only");
    case "unavailable": return tr("Not available");
    case "capped": return tr("Cut at the size limit");
    case "dropped_backpressure": return tr("Lost: the recorder was busy");
    case "storage_failure": return tr("Lost: storage failed");
    case "not_applicable": return tr("None for this call");
    default: return plain(state, 40);
  }
}

const bytesWord = (n: number): string => (n < 1024 ? tr("{0} B", n) : n < 1024 * 1024 ? tr("{0} KiB", Math.round(n / 1024)) : tr("{0} MiB", (n / (1024 * 1024)).toFixed(1)));
const approvalWord = (a: string | null): string => (a === null || a === "none" ? tr("None needed") : a === "once" ? tr("Allowed once") : a === "session" ? tr("Allowed for the session") : a === "auto" ? tr("Allowed by the mode") : a === "denied" ? tr("Denied") : plain(a, 20));
const ingressWord = (i: string): string => (i === "local-http" ? tr("Local HTTP") : i === "openai-tunnel" ? tr("OpenAI tunnel") : i === "cloudflare-named" ? tr("Cloudflare named tunnel") : i === "cloudflare-quick" ? tr("Cloudflare quick tunnel") : i === "local" ? tr("This editor") : plain(i, 30));
const durationWord = (c: TraceCall): string => (c.durationMs === null ? "-" : c.durationMs < 1000 ? tr("{0} ms", c.durationMs) : tr("{0} s", (c.durationMs / 1000).toFixed(1)));
const when = (ms: number): string => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");

function streamLine(t: TraceView): { text: string; tone: Tone } {
  switch (t.stream) {
    case "live": return { text: t.paused ? tr("Live, display paused") : tr("Live"), tone: t.paused ? "warn" : "ok" };
    case "connecting": return { text: tr("Connecting…"), tone: "neutral" };
    case "reconnecting": return { text: tr("Reconnecting…"), tone: "warn" };
    case "disconnected": return { text: tr("Disconnected: showing what was loaded"), tone: "warn" };
    case "unavailable": return { text: tr("Recording is not available"), tone: "error" };
    case "idle": return { text: tr("Not connected"), tone: "neutral" };
  }
}

function modeWord(mode: string | undefined): string {
  return mode === "metadata_only" ? tr("Metadata only") : mode === "debug" ? tr("Time-limited debug capture") : tr("Safe full trace");
}

function gapText(reason: string): string {
  switch (reason) {
    case "retention": return tr("Some events older than the retention limit were removed before this page caught up. The list was reloaded from what is kept.");
    case "cleared": return tr("The history was cleared. The list was reloaded.");
    case "replay_limit": return tr("More events arrived while this page was away than can be replayed. The list was reloaded from the store.");
    case "missed_events": return tr("Some live events did not arrive. The list was reloaded from the store.");
    default: return tr("The live feed could not be continued exactly. The list was reloaded from the store.");
  }
}

function header(t: TraceView): Block[] {
  const blocks: Block[] = [];
  const h = t.health;
  if (t.stream === "unavailable" || h?.available === false) {
    blocks.push({ t: "banner", tone: "error", icon: "warning", title: tr("Call history is not being recorded"), text: plain(h?.reason ?? t.error ?? tr("The gateway's trace store could not be opened."), 200) });
    return blocks;
  }
  if (h && h.state === "degraded") blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Recording is degraded"), text: tr("{0} events were lost ({1}). Calls still run normally; this history has gaps.", h.dropped ?? 0, plain(h.lastError ?? tr("the recorder was busy"), 120)) });
  if (h?.recoveredFromCorruption) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("The history database was damaged"), text: tr("It was set aside and a new one started. The damaged files were kept, not deleted.") });
  if (t.gap) blocks.push({ t: "banner", tone: "warn", icon: "info", title: tr("History gap"), text: gapText(t.gap.reason) });
  if (h?.policy?.mode === "metadata_only") blocks.push({ t: "banner", tone: "neutral", icon: "eye-closed", title: tr("Capture is metadata only"), text: tr("Calls are listed, but their input and output are not stored. Change this under Capture settings.") });
  if (h?.policy?.mode === "debug") blocks.push({ t: "banner", tone: "warn", icon: "debug", title: tr("Debug capture is on"), text: h.policy.debugExpiresMs ? tr("Larger payloads are stored until {0}. Credentials are still never stored.", when(h.policy.debugExpiresMs)) : tr("Larger payloads are stored. Credentials are still never stored.") });
  return blocks;
}

function controls(t: TraceView): Block[] {
  const s = streamLine(t);
  const h = t.health;
  const facts: { k: string; v: string }[] = [
    { k: tr("Live feed"), v: s.text },
    { k: tr("Capture mode"), v: modeWord(h?.policy?.mode) },
  ];
  if (h?.available !== false && h?.calls !== undefined) facts.push({ k: tr("Stored"), v: tr("{0} calls, {1}", h.calls, bytesWord((h.indexBytes ?? 0) + (h.payloadBytes ?? 0))) });
  if (h?.policy) facts.push({ k: tr("Kept for"), v: tr("{0} days, at most {1} calls", h.policy.ttlDays, h.policy.maxCalls.toLocaleString("en-US")) });
  const items: Button[] = [
    t.paused ? { label: t.newCount > 0 ? tr("Resume ({0} new)", t.newCount) : tr("Resume"), icon: "debug-continue", action: "ui.trace.live", target: "resume", primary: true } : { label: tr("Pause display"), icon: "debug-pause", action: "ui.trace.live", target: "pause" },
    { label: tr("Capture settings"), icon: "settings-gear", action: "trace.configure" },
    { label: tr("Export"), icon: "export", action: "trace.export" },
    { label: tr("Clear history"), icon: "trash", action: "trace.clear", danger: true },
    { label: tr("Open live log"), icon: "output", action: "audit.open" },
  ];
  return [
    { t: "facts", items: facts },
    { t: "buttons", label: tr("Activity actions"), items },
    { t: "text", small: true, text: tr("Pausing only freezes what is drawn; recording and the live feed go on. Clearing removes finished calls only and never stops or changes a running one.") },
  ];
}

function statusLabel(f: StatusFilter): string {
  return f === "all" ? tr("All") : f === "running" ? tr("Running") : f === "failed" ? tr("Failed or unknown") : f === "denied" ? tr("Refused") : tr("Completed");
}

function filters(t: TraceView): Block[] {
  const count = (f: StatusFilter): number | undefined => (f === "all" ? t.counts.all : f === "running" ? t.counts.running : f === "failed" ? t.counts.failed : f === "denied" ? t.counts.denied : undefined);
  return [
    { t: "filters", label: tr("Scope"), items: [
      { label: tr("This workspace"), action: "ui.trace.scope", target: "workspace", active: t.scope === "workspace" },
      { label: tr("All workspaces"), action: "ui.trace.scope", target: "all", active: t.scope === "all" },
    ] },
    { t: "filters", label: tr("Status"), items: STATUS_FILTERS.map((f) => { const c = count(f); return { label: statusLabel(f), ...(c === undefined ? {} : { count: c }), action: "ui.trace.status" as const, target: f, active: t.status === f }; }) },
    { t: "search", label: tr("Search calls (tool, caller, operation, agent)"), value: t.text },
  ];
}

/** What the loaded calls add up to: how they ended, and which tools made them. Only counts of calls the page lists. */
function summary(rows: TraceCall[]): Block[] {
  if (rows.length === 0) return [];
  const byStatus = new Map<string, { label: string; value: number; tone: Tone }>();
  const byTool = new Map<string, number>();
  for (const c of rows) {
    const s = statusWord(c.status);
    const e = byStatus.get(s.text);
    if (e) e.value++; else byStatus.set(s.text, { label: s.text, value: 1, tone: s.tone });
    const tool = plain(c.tool, 40);
    byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
  }
  const outcomes = [...byStatus.values()].sort((a, b) => b.value - a.value);
  const ranked = [...byTool.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, 4).map(([label, value]) => ({ label, value, tone: "neutral" as Tone }));
  const rest = ranked.slice(4).reduce((n, [, v]) => n + v, 0);
  if (rest > 0) top.push({ label: tr("Other tools"), value: rest, tone: "neutral" });
  return [
    { t: "chart", kind: "donut", label: tr("How the loaded calls ended"), summary: outcomes.map((o) => tr("{0}: {1}", o.label, o.value)).join("; "), items: outcomes },
    { t: "chart", kind: "shares", label: tr("Tools the loaded calls used"), summary: top.map((o) => tr("{0}: {1}", o.label, o.value)).join("; "), items: top },
  ];
}

function rowOf(c: TraceCall, selected: boolean, now: number): GridRow {
  const s = statusWord(c.status);
  const cell = (text: string, extra: Partial<Cell> = {}): Cell => ({ text, ...extra });
  const data = c.input.state === "captured" && c.output.state === "captured" ? tr("Captured") : c.input.state === "disabled_by_policy" ? tr("Metadata only") : c.input.state === "omitted_sensitive" || c.output.state === "omitted_sensitive" ? tr("Withheld") : c.input.state === "redacted" || c.output.state === "redacted" ? tr("Masked") : captureWord(isOpen(c) ? c.input.state : c.output.state === "unavailable" ? c.input.state : c.output.state);
  return {
    id: c.spanId,
    cells: [
      cell(now - c.startedMs < 45_000 ? agoBare(0) : tr("{0} ago", agoBare(now - c.startedMs)), { strong: true }),
      cell(plain(c.tool, 40) + (c.parentOperationId ? tr(" (from eval)") : "")),
      cell(plain(c.agentId ? `${c.principal} / ${c.agentId}` : c.principal, 50)),
      cell(s.text, { icon: s.icon, tone: s.tone }),
      cell(durationWord(c)),
      cell(data),
    ],
    select: { label: selected ? tr("Hide details") : tr("Details"), icon: selected ? "chevron-down" : "chevron-right", action: "ui.trace.select", target: c.spanId },
    selected,
  };
}

function excerptBlocks(label: string, kind: "input" | "output" | "error", c: TraceCall, ex: Excerpt | undefined, field: { state: string; bytes: number | null }): Block[] {
  const blocks: Block[] = [];
  blocks.push({ t: "text", small: true, text: tr("{0}: {1}", label, captureWord(field.state)) + (ex && ex.redactions > 0 ? tr(" ({0} masked)", ex.redactions) : "") });
  if (ex === undefined) {
    if (field.state === "captured" || field.state === "redacted" || field.state === "capped" || field.state === "partially_captured") blocks.push({ t: "text", small: true, text: tr("Loading…") });
    return blocks;
  }
  const shown = clip(ex.text, SHOWN_EXCERPT);
  blocks.push({ t: "pre", label, text: shown.text });
  const more = ex.truncated || shown.cut;
  if (ex.originalBytes > ex.totalBytes) blocks.push({ t: "text", small: true, text: tr("Stored {0} of {1}. The rest was cut at the size limit or masked.", bytesWord(ex.totalBytes), bytesWord(ex.originalBytes)) });
  blocks.push({ t: "buttons", label: tr("Payload actions"), items: [{ label: more ? tr("Open full text ({0})", bytesWord(ex.totalBytes)) : tr("Open in editor"), icon: "go-to-file", action: "trace.openPayload", target: `${c.spanId}:${kind}` }] });
  return blocks;
}

function overview(st: UiState, t: TraceView, d: NonNullable<TraceView["detail"]>): Block[] {
  const c = d.call;
  const s = statusWord(c.status);
  const blocks: Block[] = [];
  blocks.push({ t: "facts", items: [
    { k: tr("Tool"), v: plain(c.tool, 60) },
    { k: tr("Status"), v: s.text },
    { k: tr("Result code"), v: c.outcome === null ? tr("Not finished") : c.outcome === "ok" ? tr("ok") : plain(c.outcome, 40) },
    { k: tr("Caller"), v: plain(c.principal, 60) },
    { k: tr("Reached CodeMCP through"), v: ingressWord(c.ingress) },
    { k: tr("Category"), v: plain(c.category, 20) },
    { k: tr("Approval"), v: approvalWord(c.approval) },
    ...(c.mode ? [{ k: tr("Permission mode"), v: plain(c.mode, 30) }] : []),
    { k: tr("Started"), v: when(c.startedMs) },
    { k: tr("Duration"), v: durationWord(c) },
    ...(c.operationId ? [{ k: tr("Operation"), v: plain(c.operationId, 60) }] : [{ k: tr("Operation"), v: tr("None: the call was refused before it reached a workspace") }]),
    ...(c.workspace ? [{ k: tr("Workspace generation"), v: c.generation === null ? tr("Unknown") : String(c.generation) }] : []),
    ...(c.agentId ? [{ k: tr("Managed agent"), v: tr("{0}, attempt {1}", plain(c.agentId, 40), c.attempt ?? "?") }] : []),
    ...(c.parentOperationId ? [{ k: tr("Made by eval operation"), v: plain(c.parentOperationId, 60) }] : []),
    ...(c.resourceId ? [{ k: tr("Started"), v: tr("{0}. This call has ended; what it started has its own lifetime (see Operations).", plain(c.resourceId, 60)) }] : []),
    { k: tr("Input"), v: captureWord(c.input.state) },
    { k: tr("Output"), v: captureWord(c.output.state) },
    { k: tr("Delivery to the AI client"), v: tr("Not observable: CodeMCP records what it returned, not whether the client received it.") },
  ] });
  if (c.status === "unknown") blocks.push({ t: "text", tone: "error", text: tr("CodeMCP lost track of how this call ended (for example the gateway restarted while it ran). It may or may not have taken effect. Check outside CodeMCP.") });
  const actions: Button[] = [];
  const log = c.operationId ? logOf(st.logs?.logs, { id: c.operationId, kind: "call" }) : undefined;
  if (log) actions.push(openLogButton(log));
  const resourceLog = c.resourceId ? logOf(st.logs?.logs, { id: c.resourceId, kind: "process" }) : undefined;
  if (resourceLog && resourceLog.id !== log?.id) actions.push(openLogButton(resourceLog));
  if (c.operationId && (isOpen(c) || c.resourceId)) actions.push({ label: tr("Open Operations"), icon: "list-flat", route: "operations" });
  if (actions.length > 0) blocks.push({ t: "buttons", label: tr("Call actions"), items: actions });
  if (d.children.length > 0) blocks.push({ t: "list", label: tr("Calls made by this call"), items: d.children.slice(0, 50).map((k) => { const ks = statusWord(k.status); return { id: k.spanId, title: plain(k.tool, 50), subtitle: tr("{0} · {1}", ks.text, durationWord(k)), status: { label: ks.text, tone: ks.tone, icon: ks.icon }, select: { label: tr("Details"), icon: "chevron-right", action: "ui.trace.select" as const, target: k.spanId } }; }) });
  void t;
  return blocks;
}

function changes(st: UiState, d: NonNullable<TraceView["detail"]>): Block[] {
  const c = d.call;
  const blocks: Block[] = [];
  const recs = c.operationId ? (st.changes?.recent ?? []).filter((r) => r.operationId === c.operationId) : [];
  if (recs.length === 0) {
    const text = c.tool === "run_command" || c.tool === "process_start" || c.tool === "eval" || c.tool === "test_run"
      ? tr("A program can change files outside the editor, which CodeMCP cannot observe completely. No complete list of changed files exists for this call.")
      : st.changes === undefined ? tr("Change records are loading or unavailable.") : tr("No change record is kept for this call. Records live in the workspace host's memory and end when the workspace is released.");
    blocks.push({ t: "text", text });
    return blocks;
  }
  for (const r of recs) {
    blocks.push({ t: "list", label: tr("Changed files"), items: r.files.slice(0, 50).map((f) => ({ id: `${r.id}:${f.root}:${f.path}`, title: plain(f.path, 100), subtitle: tr("{0} · +{1} −{2} · {3}", f.kind, f.added, f.removed, f.verified ? tr("verified on disk") : f.saved ? tr("saved") : tr("not saved")), actions: [{ label: tr("Open comparison"), icon: "git-compare", action: "change.diff" as const, target: `${f.root}:${f.path}` }] })) });
  }
  return blocks;
}

function timeline(d: NonNullable<TraceView["detail"]>): Block[] {
  const word = (ty: string): string => {
    switch (ty) {
      case "call.received": return tr("Request received");
      case "call.bound": return tr("Bound to the active workspace");
      case "approval.requested": return tr("Approval requested");
      case "call.dispatched": return tr("Dispatched");
      case "call.finished": return tr("Finished");
      case "call.recovered": return tr("Recovered after a restart: outcome unknown");
      default: return plain(ty, 40);
    }
  };
  return [{ t: "timeline", label: tr("Timeline"), items: d.events.map((e) => { const s = e.status ? statusWord(e.status) : undefined; return { title: word(e.type), time: when(e.atMs), ...(s ? { status: s.text } : {}), tone: s?.tone ?? "neutral", icon: s?.icon ?? "circle-filled" }; }), empty: { title: tr("No events"), text: tr("Nothing was recorded for this call.") } }];
}

function artifacts(d: NonNullable<TraceView["detail"]>): Block[] {
  const blocks: Block[] = [];
  if (d.payloads.length === 0) blocks.push({ t: "text", text: tr("No content is stored for this call: {0}.", `${captureWord(d.call.input.state)} / ${captureWord(d.call.output.state)}`) });
  blocks.push({ t: "list", label: tr("Stored content"), items: d.payloads.map((p) => ({ id: p.kind, title: p.kind === "input" ? tr("Input") : p.kind === "output" ? tr("Output") : tr("Error"), subtitle: tr("{0} · {1}", captureWord(p.state), bytesWord(p.bytes)), actions: [{ label: tr("Open in editor"), icon: "go-to-file", action: "trace.openPayload" as const, target: `${d.call.spanId}:${p.kind}` }] })) });
  blocks.push({ t: "text", small: true, text: tr("Stored content opens read-only. Screenshots and other binary data are never stored. Output a command printed is in its execution log (see Overview).") });
  return blocks;
}

function detail(st: UiState, t: TraceView): Block[] {
  if (t.detailError !== undefined) return [{ t: "banner", tone: "warn", icon: "warning", title: tr("Could not load this call"), text: plain(t.detailError, 160) }];
  const d = t.detail;
  if (d === undefined) return [{ t: "text", text: tr("Loading…") }];
  const tabLabel = (x: TraceTab): string => x === "overview" ? tr("Overview") : x === "input" ? tr("Input") : x === "output" ? tr("Output") : x === "changes" ? tr("Changes") : x === "timeline" ? tr("Timeline") : tr("Artifacts");
  const blocks: Block[] = [
    { t: "heading", text: tr("Call: {0}", plain(d.call.tool, 50)), level: 3 },
    { t: "filters", label: tr("Call details"), items: TRACE_TABS.map((x) => ({ label: tabLabel(x), action: "ui.trace.tab" as const, target: x, active: t.tab === x })) },
  ];
  switch (t.tab) {
    case "overview": blocks.push(...overview(st, t, d)); break;
    case "input": blocks.push(...excerptBlocks(tr("Input"), "input", d.call, t.excerpts.input, d.call.input), { t: "text", small: true, text: tr("This is what the AI client asked for, with credentials masked. It is not what any secret looked like.") }); break;
    case "output": {
      blocks.push(...excerptBlocks(tr("Output"), "output", d.call, t.excerpts.output, d.call.output));
      if (t.excerpts.error !== undefined || d.payloads.some((p) => p.kind === "error")) blocks.push(...excerptBlocks(tr("Error"), "error", d.call, t.excerpts.error, { state: d.payloads.find((p) => p.kind === "error")?.state ?? "unavailable", bytes: null }));
      if (t.live !== undefined) blocks.push({ t: "pre", label: tr("Live output"), text: clip(t.live.text, 16384).text }, { t: "text", small: true, text: t.live.running ? tr("Live output of the command, masked, from its execution log. It updates while the command runs and is not part of the result below.") : tr("Output of the command, masked, from its execution log (finished).") });
      blocks.push({ t: "text", small: true, text: tr("This is the result CodeMCP returned to the AI client. It was recorded when it was returned, not read from your files again.") });
      break;
    }
    case "changes": blocks.push(...changes(st, d)); break;
    case "timeline": blocks.push(...timeline(d)); break;
    case "artifacts": blocks.push(...artifacts(d)); break;
  }
  return blocks;
}

/** The explorer: summary, live controls, filters, the paged list and the details of the selected call. */
export function traceExplorer(st: UiState): Block[] {
  const t = st.trace;
  if (t === undefined) return [{ t: "banner", tone: "neutral", icon: "sync", title: tr("Call history"), text: tr("The gateway has not answered yet.") }];
  const blocks: Block[] = [...header(t), ...controls(t), ...filters(t)];
  if (t.stream === "unavailable") return blocks;
  const rows = t.rows.map((c) => rowOf(c, c.spanId === t.selected, st.now));
  const list: Block[] = [
    ...summary(t.rows),
    { t: "grid", label: tr("Tool calls"), nowrap: true, head: [tr("When"), tr("Tool"), tr("Caller"), tr("Status"), tr("Duration"), tr("Data")], rows, empty: t.loaded
      ? (t.text !== "" || t.status !== "all" ? { title: tr("No call matches"), text: tr("Nothing in the history matches this filter.") } : { title: tr("No tool calls yet"), text: t.health?.policy?.mode === "metadata_only" ? tr("Calls will be listed here as they happen. Their content is not stored in this mode.") : tr("Calls will appear here as they happen, without refreshing.") })
      : { title: tr("Loading…"), text: tr("Reading the history.") } },
  ];
  list.push({ t: "text", small: true, text: tr("Showing {0} of {1} matching calls.", rows.length, t.total) });
  if (t.hasMore) list.push({ t: "buttons", label: tr("Older calls"), items: [{ label: tr("Load older calls"), icon: "arrow-down", action: "ui.trace.more", target: "older" }] });
  // The details only take room once a call is chosen; until then the list has the whole page.
  if (t.selected === undefined) blocks.push(...list);
  else blocks.push({ t: "split", label: tr("Tool calls and details"), primary: list, detail: detail(st, t) });
  return blocks;
}
