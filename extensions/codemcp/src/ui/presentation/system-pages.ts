// The Diagnostics and About pages.
import { aboutRows, diagnosticsChecks, elapsed, fallbacks, gatewayVersionMismatch, healthWord, redactReport, type Check, type CheckId, type Health, type UiState } from "../models.js";
import { currentLanguage, t } from "../../i18n.js";
import { updateNeeded, type Snapshot } from "../status.js";
import { channelBadge, channelFacts, type ChannelFact, type ChannelId } from "./channels.js";
import { plain, plainFull } from "./copy.js";
import { gatewaySummary, overallTitle, workspaceName } from "./selectors.js";
import { clientWire } from "./wire-ids.js";
import { type Badge, type Block, type PageHead, type Row, type Tone } from "./blocks.js";

const CHECK_TONE: Record<Health, Tone> = { connected: "ok", degraded: "warn", blocked: "error", inactive: "neutral", unsupported: "neutral", notConfigured: "neutral" };

const CHECK_ICON: Record<Health, string> = { connected: "pass", degraded: "warning", blocked: "error", inactive: "circle-outline", unsupported: "circle-slash", notConfigured: "gear" };

const isFailure = (h: Health): boolean => h === "blocked" || h === "degraded";

function healthBadge(h: Health, word = healthWord(h)): Badge {
  return { label: word.charAt(0).toUpperCase() + word.slice(1), tone: CHECK_TONE[h], icon: CHECK_ICON[h] };
}

/** The word of a group says only what its checks allow: the worst failure first, "connected" only when all are. */
function groupHealth(checks: Check[]): Health {
  const order: Health[] = ["blocked", "degraded"];
  const bad = order.find((h) => checks.some((c) => c.health === h));
  if (bad) return bad;
  if (checks.some((c) => c.health === "connected") && checks.every((c) => c.health === "connected" || c.health === "notConfigured")) return "connected";
  return checks.find((c) => c.health !== "connected" && c.health !== "notConfigured")?.health ?? "notConfigured";
}

const detailOf = (c: Check): string => plainFull(redactReport(c.detail));

const checkRow = (c: Check, id: string = c.id): Row => ({ id, title: c.name, text: detailOf(c), status: healthBadge(c.health) });

interface Group { id: string; icon: string; title: string; members: CheckId[]; text: (checks: Check[]) => string; word?: (health: Health) => string | undefined }

/** One row per group: its worst detail when something fails, a short description otherwise, and every check inside. */
function groupRow(all: Check[], g: Group): Row | undefined {
  const checks = all.filter((c) => g.members.includes(c.id));
  if (checks.length === 0) return undefined;
  const health = groupHealth(checks);
  const failed = checks.find((c) => c.health === health && isFailure(health));
  return {
    id: g.id, icon: g.icon, title: g.title,
    text: failed ? `${failed.name}: ${detailOf(failed)}` : g.text(checks),
    status: healthBadge(health, g.word?.(health)),
    body: [{ t: "rows", label: g.title, items: checks.map((c) => checkRow(c, `${g.id}.${c.id}`)) }],
  };
}

const TUNNEL_CHECK: Partial<Record<ChannelId, CheckId>> = { openai: "openai", named: "cloudflareNamed", quick: "cloudflareQuick" };

/** The remote tunnels, counted by the state each one is really in; one row each, the same facts the other views show. */
function tunnelRow(facts: ChannelFact[]): Row {
  const title = t("presentation.diagnostics.remote_tunnels");
  const failed = facts.find((f) => f.state === "blocked") ?? facts.find((f) => f.state === "degraded");
  const detail = (f: ChannelFact): string | undefined => (f.detail === undefined ? undefined : plainFull(redactReport(f.detail)));
  return {
    id: "tunnels", icon: "cloud", title,
    text: failed ? `${failed.name}: ${detail(failed) ?? failed.status}` : facts.map((f) => f.name).join(", "),
    status: channelBadge(facts),
    body: [{ t: "rows", label: title, items: facts.map((f): Row => {
      const text = detail(f);
      return { id: `tunnels.${TUNNEL_CHECK[f.id]}`, title: f.name, ...(text === undefined ? {} : { text }), status: { label: f.status, tone: f.tone, icon: f.icon }, go: f.open };
    }) }],
  };
}

export const diagnosticsHead = (): PageHead => ({
  buttons: [
    { label: t("presentation.pages_core.refresh"), icon: "refresh", action: "data.refresh" },
    { label: t("common.open_settings"), icon: "gear", action: "settings.open", iconOnly: true },
  ],
  // Restarting the gateway drops every connection, so it is kept away from Refresh; the command asks before doing it.
  more: [
    { label: t("presentation.pages.copy_diagnostics"), icon: "copy", action: "diagnostics.copy" },
    { label: t("common.restart_gateway"), icon: "debug-restart", action: "gateway.restart", danger: true },
  ],
});

/** What each MCP client asked for: tells whether a refresh in the client reached the gateway. */
function contactBlocks(s: Snapshot): Block[] {
  const contacts = s.mcp?.actual?.contacts ?? [];
  if (contacts.length === 0) return [];
  const at = (ms: number | undefined): string => (ms === undefined ? t("presentation.diagnostics.not_since_the_gateway_started") : new Date(ms).toLocaleTimeString(currentLanguage()));
  return [{ t: "disclosure", summary: t("presentation.diagnostics.what_clients_asked_for"), blocks: [{ t: "rows", label: t("presentation.diagnostics.what_clients_asked_for"), items: contacts.map((c): Row => ({
    id: `contact.${clientWire(c.principal)}`, title: plain(c.label, 60),
    text: [
      `tools/list: ${at(c.listMs)}`, `initialize: ${at(c.initializeMs)}`, `server/discover: ${at(c.discoverMs)}`,
      ...(c.refused ? [t("presentation.diagnostics.last_refusal", { request: plain(c.refused.method, 40), code: c.refused.code, time: at(c.refused.atMs) }).replace(/ {2,}/g, " ")] : []),
    ].join(" · "),
  })) }] }];
}

/** The one failure that only the person can end: what happened, what was not touched, and the step to take. */
function updateBlocks(s: Snapshot): Block[] {
  if (!updateNeeded(s) || s.link.state !== "failed") return [];
  const g = gatewaySummary(s);
  const [open, ...rest] = g.actions.filter((a) => a.route !== "diagnostics");
  return [{
    t: "card", tone: g.tone, icon: g.icon, title: overallTitle(s), ...(g.detail ? { text: g.detail } : {}), ...(open ? { button: open } : {}), buttons: rest,
    body: [
      { t: "facts", items: [
        { k: t("common.workspace"), v: workspaceName(s) },
        { k: t("presentation.diagnostics.state"), v: t("presentation.diagnostics.stopped_retrying") },
        { k: t("presentation.diagnostics.error_code"), v: s.link.code ?? "" },
      ] },
      { t: "text", text: t("presentation.diagnostics.existing_data_is_kept"), small: true },
    ],
  }];
}

export function diagnostics(st: UiState): Block[] {
  const checks = diagnosticsChecks(st);
  const s = st.snapshot;
  const i = st.info;
  const bad = checks.filter((c) => isFailure(c.health) && c.id !== "overall");
  const hello = s.companion.state === "connected" ? s.companion.hello : undefined;
  const gatewayVersion = i?.version ?? (s.link.state === "attached" ? s.link.gatewayVersion : undefined);
  const where = st.features.remoteName ? t("ui.models.remote_remotename", { remoteName: st.features.remoteName }) : t("presentation.diagnostics.local_window");

  const core: Group[] = [
    {
      id: "host", icon: "window", title: t("presentation.diagnostics.vs_code_and_workspace_host"), members: ["editor", "workspaceHost", "trust"],
      text: () => [where, hello ? `${hello.platform} ${hello.arch}` : undefined, st.features.trusted ? t("presentation.diagnostics.workspace_trusted") : undefined].filter((x) => x !== undefined).join(" · "),
    },
    {
      id: "gateway", icon: "package", title: t("presentation.diagnostics.native_module_and_gateway"), members: ["native", "gateway"],
      text: (c) => gatewayVersion !== undefined ? t("ui.models.protocol", { version: gatewayVersion, protocolVersion: i?.protocolVersion ?? s.protocolVersion }) : c.map(detailOf).join(" · "),
    },
    { id: "mcp", icon: "terminal", title: t("ui.models.mcp_endpoint"), members: ["mcp"], text: (c) => c.map(detailOf).join(" · ") },
    { id: "workspace", icon: "folder", title: t("common.active_workspace"), members: ["workspace"], text: (c) => c.map(detailOf).join(" · ") },
  ];
  const optional: Group[] = [
    { id: "browser", icon: "browser", title: t("ui.models.browser_tools"), members: ["browser"], text: (c) => c.map(detailOf).join(" · "), word: (h) => (h === "connected" ? t("common.available") : undefined) },
  ];
  const rowsOf = (groups: Group[]): Row[] => groups.map((g) => groupRow(checks, g)).filter((r) => r !== undefined);
  const coreRows = rowsOf(core);
  const optionalRows = [tunnelRow(channelFacts(st).filter((f) => f.id !== "local")), ...rowsOf(optional)];

  // The headline speaks for the core; a failing optional service is named beside it, never mixed into the core's count.
  const coreBad = bad.filter((c) => core.some((g) => g.members.includes(c.id)));
  const optionalBad = bad.filter((c) => !coreBad.includes(c));
  const tone: Tone = coreBad.some((c) => c.health === "blocked") ? "error" : coreBad.length ? "warn" : "ok";
  const optionalNote = optionalBad.length ? t("presentation.diagnostics.optional_to_look_at", { names: optionalBad.map((c) => c.name).join(", ") }) : undefined;
  const blocks: Block[] = [...updateBlocks(s), {
    t: "status",
    status: {
      tone, icon: tone === "ok" ? "pass" : "warning",
      label: coreBad.length ? t("presentation.pages.to_look_at", { issues: coreBad.length })
        : coreRows.every((r) => r.status?.tone === "ok") ? t("presentation.diagnostics.core_services_are_connected") : t("presentation.pages.no_problems_found"),
    },
    text: coreBad.length ? [coreBad.map((c) => c.name).join(", "), optionalNote].filter((x) => x !== undefined).join(". ")
      : optionalNote ?? t("presentation.diagnostics.optional_connections_are_listed_separately"),
  }];
  if (bad.length) {
    blocks.push({ t: "heading", text: t("presentation.diagnostics.failures"), level: 2 }, { t: "rows", label: t("presentation.diagnostics.failures"), items: bad.map((c) => checkRow(c, `failure.${c.id}`)) });
    const fb = fallbacks(checks);
    if (fb.length) blocks.push({ t: "heading", text: t("presentation.pages.expected_fallbacks"), level: 2 }, { t: "steps", label: t("presentation.pages.fallbacks"), items: fb });
  }
  blocks.push({ t: "heading", text: t("presentation.diagnostics.core_checks"), level: 2 }, { t: "rows", label: t("presentation.diagnostics.core_checks"), items: coreRows });
  blocks.push({ t: "heading", text: t("presentation.diagnostics.optional_services"), level: 2 }, { t: "rows", label: t("presentation.diagnostics.optional_services"), items: optionalRows });

  blocks.push({ t: "heading", text: t("presentation.diagnostics.technical_details"), level: 2, link: { label: t("presentation.diagnostics.open_live_log"), icon: "output", route: "tools.activity" } });
  if (i) {
    blocks.push({
      t: "disclosure", summary: t("presentation.diagnostics.gateway_information"),
      blocks: [{ t: "facts", items: [
        { k: t("common.version"), v: t("ui.models.protocol", { version: i.version, protocolVersion: i.protocolVersion }) },
        { k: t("presentation.pages.local_mcp_http"), v: i.bindAddress === null ? t("presentation.pages.off_no_listening_socket") : t("presentation.pages.loopback_only", { value: plain(i.bindAddress, 40) }) },
        { k: t("presentation.pages.mcp_versions"), v: i.mcpVersions.join(", ") },
        { k: t("presentation.pages.transports"), v: i.transports.join(", ") },
        { k: t("presentation.pages.tools"), v: String(i.toolCount) },
        { k: t("presentation.pages.recent_requests"), v: t("presentation.pages.total_errors_not_ok", { total: i.metrics.total, errors: i.metrics.errors }) },
        { k: t("presentation.pages.uptime"), v: elapsed(i.uptimeMs) },
      ] }],
    });
  }
  blocks.push(...contactBlocks(s));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ about

export const aboutHead = (): PageHead => ({ buttons: [{ label: t("presentation.about.copy_system_info"), icon: "copy", action: "about.copy" }] });

export function about(st: UiState): Block[] {
  const a = st.features.about;
  const version = a?.version ?? st.snapshot.componentVersion;
  const blocks: Block[] = [{ t: "status", status: { label: `CodeMCP ${version}`, tone: "neutral", icon: "package" }, text: t("presentation.pages.gives_mcp_clients_controlled_access_to") }];
  if (gatewayVersionMismatch(st)) blocks.push({ t: "card", tone: "warn", icon: "warning", title: t("presentation.pages.the_gateway_is_a_different_version"), text: t("presentation.pages.the_extension_and_the_gateway_must"), button: { label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" } });

  const facts = new Map(aboutRows(st).map((r) => [r.k, plain(r.k === t("ui.models.repository") ? r.v : redactReport(r.v), 240)]));
  // Everything the copied report has, split: what a bug report asks first, then the build.
  const pick = (...keys: string[]): { k: string; v: string }[] => keys.flatMap((k) => (facts.has(k) ? [{ k, v: facts.get(k)! }] : []));
  blocks.push(
    { t: "heading", text: t("presentation.about.installation"), level: 2 },
    { t: "facts", items: pick(t("ui.models.extension"), t("ui.models.editor"), t("ui.models.workspace_host"), t("common.gateway"), t("ui.models.license")) },
    { t: "disclosure", summary: t("presentation.about.build_details"), blocks: [{ t: "facts", items: pick(t("common.version"), t("ui.models.commit"), t("ui.models.built"), t("ui.models.native_module"), t("ui.models.protocol_2")) }] },
  );

  const repository = facts.get(t("ui.models.repository"));
  blocks.push(
    { t: "heading", text: t("presentation.about.resources"), level: 2 },
    {
      t: "rows", label: t("presentation.about.resources"), items: [
        { id: "about.whatsNew", icon: "book", title: t("presentation.about.whats_new"), text: t("presentation.about.release_notes_and_setup_steps"), go: { label: t("presentation.about.whats_new"), route: "whatsNew" } },
        ...(repository === undefined ? [] : [{ id: "about.repository", icon: "link", title: t("ui.models.repository"), text: repository }]),
        { id: "about.diagnostics", icon: "pulse", title: t("common.diagnostics"), text: t("presentation.about.inspect_the_running_installation"), go: { label: t("common.open_diagnostics"), route: "diagnostics" } },
        { id: "about.settings", icon: "gear", title: t("common.open_settings"), go: { label: t("common.open_settings"), action: "settings.open" } },
      ],
    },
  );
  return blocks;
}
