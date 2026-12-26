// What the Capabilities page says: upstream MCP servers, their tools, the definitions found on disk and the problems in
// them, from the gateway's `capabilities.snapshot` and `capabilities.tools` as decoded by capabilities-model.ts. The page
// only names a server or definition; every effect is a host command with its own question. No secret, header or
// environment value is ever in a block: of a credential the page says only its type and whether one is there.
import { t } from "../../i18n.js";
import { redactReport, type UiState } from "../models.js";
import { bundleKey, DEFINITION_KINDS, definitionKey, PROTOCOL_VERSION, type CapDefinition, type CapHealth, type CapKind, type CapServer, type CapSnapshot, type CapState, type CapTool } from "../capabilities-model.js";
import type { ActionId, Button } from "./actions.js";
import type { Badge, Block, PageHead, Row, Tone } from "./blocks.js";
import { plain } from "./copy.js";
import type { Topic } from "./store.js";

export const CAP_TABS = ["overview", "servers", "tools", "definitions", "profiles", "bundles", "diagnostics"] as const;
export type CapTab = (typeof CAP_TABS)[number];
export const isCapTab = (v: unknown): v is CapTab => typeof v === "string" && (CAP_TABS as readonly string[]).includes(v);

export interface CapView { capTab: CapTab; capSelected?: string | undefined; capQuery: string; reveal?: number | undefined }

const MAX_TOOL_ROWS = 100;

export function tabLabel(tab: CapTab): string {
  switch (tab) {
    case "overview": return t("capabilities.tab.overview");
    case "servers": return t("capabilities.tab.servers");
    case "tools": return t("capabilities.tab.tools");
    case "definitions": return t("capabilities.tab.definitions");
    case "profiles": return t("capabilities.tab.profiles");
    case "bundles": return t("capabilities.tab.bundles");
    case "diagnostics": return t("common.diagnostics");
  }
}

export const capabilitiesTopics = (tab: CapTab): Topic[] => (tab === "servers" ? ["capSnapshot", "capItems", "capTools"] : tab === "tools" ? ["capSnapshot", "capTools"] : tab === "definitions" ? ["capSnapshot", "skills"] : ["capSnapshot"]);

const badge = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });
const clean = (text: string, max: number): string => plain(redactReport(text), max);

function healthBadge(health: CapHealth): Badge {
  switch (health) {
    case "ready": return badge(t("common.ready"), "ok", "pass");
    case "connecting": return badge(t("capabilities.health.connecting"), "neutral", "sync");
    case "degraded": return badge(t("presentation.pages.degraded"), "warn", "warning");
    case "authRequired": return badge(t("capabilities.health.auth_required"), "warn", "key");
    case "incompatible": return badge(t("capabilities.health.incompatible"), "error", "error");
    case "failed": return badge(t("capabilities.health.failed"), "error", "error");
    case "stopped": return badge(t("capabilities.health.stopped"), "neutral", "circle-outline");
  }
}

function stateBadge(state: CapState): Badge {
  switch (state) {
    case "effective": return badge(t("capabilities.state.effective"), "ok", "pass");
    case "disabled": return badge(t("capabilities.state.disabled"), "neutral", "circle-slash");
    case "invalid": return badge(t("capabilities.state.invalid"), "error", "error");
  }
}

/** The one word of a server: what keeps it from working comes before how it is doing. */
export function serverBadge(s: CapServer): Badge {
  if (s.state === "invalid") return stateBadge(s.state);
  // The session overlay resolves as "disabled": it is told apart from the file's own switch first.
  if (s.sessionDisabled) return badge(t("capabilities.session.badge"), "neutral", "circle-slash");
  if (s.state !== "effective") return stateBadge(s.state);
  if (s.trust === "changed") return badge(t("capabilities.trust_state.changed"), "warn", "shield");
  if (s.trust === "untrusted") return badge(t("capabilities.trust_state.untrusted"), "warn", "shield");
  return healthBadge(s.health);
}

const trustWord = (trust: CapServer["trust"]): string => (trust === "trusted" ? t("capabilities.trust_state.trusted") : trust === "changed" ? t("capabilities.trust_state.changed") : t("capabilities.trust_state.untrusted"));
export const scopeWord = (scope: CapServer["scope"]): string =>
  scope === "global" ? t("capabilities.scope.global") : scope === "project" ? t("capabilities.scope.project") : scope === "projectLocal" ? t("capabilities.scope.project_local") : scope === "session" ? t("capabilities.scope.session") : t("capabilities.scope.builtin");
const transportWord = (transport: CapServer["transport"]): string => (transport === "stdio" ? t("capabilities.transport.stdio") : t("capabilities.transport.http"));

function authWord(s: CapServer, saved: boolean): string {
  if (s.auth.type === "none") return t("capabilities.auth.none");
  const state = s.auth.credential === "configured" ? t("capabilities.credential.configured") : s.auth.credential === "expired" ? t("capabilities.credential.expired")
    : saved ? t("capabilities.credential.saved_not_sent") : t("capabilities.credential.missing");
  return `${s.auth.type} · ${state}`;
}

const button = (label: string, icon: string, action: ActionId, target?: string, extra: Partial<Button> = {}): Button => ({ label, icon, action, ...(target !== undefined ? { target } : {}), ...extra });

/** The next step of this server first; everything else folded. */
function serverButtons(s: CapServer, saved: boolean): Block[] {
  const at = s.alias;
  const primary: Button[] = [];
  const menu: Button[] = [];
  const usable = s.state === "effective";
  if (s.sessionDisabled) primary.push(button(t("capabilities.button.session_enable"), "check", "capabilities.server.sessionEnable", at, { primary: true }));
  if (usable && s.trust !== "trusted") primary.push(button(t("capabilities.button.trust"), "shield", "capabilities.server.trust", at, { primary: true }));
  if (usable && s.trust === "trusted") {
    if (s.auth.type === "oauth" && s.auth.credential !== "configured") primary.push(button(t("capabilities.button.authorize"), "key", "capabilities.server.authorize", at, { primary: true }));
    if (s.health === "stopped" || s.health === "failed") primary.push(button(t("capabilities.button.connect"), "plug", "capabilities.server.connect", at, { primary: primary.length === 0 }));
    else primary.push(button(t("capabilities.button.disconnect"), "debug-disconnect", "capabilities.server.disconnect", at), button(t("capabilities.button.refresh"), "refresh", "capabilities.server.refresh", at));
    menu.push(button(t("capabilities.button.session_disable"), "debug-pause", "capabilities.server.sessionDisable", at));
  }
  if (usable && s.trust === "trusted") menu.push(button(t("capabilities.button.revoke"), "circle-slash", "capabilities.server.revoke", at, { danger: true }));
  if (usable && s.digest) menu.push(button(t("capabilities.button.lock"), "lock", "capabilities.server.lock", at));
  if (s.auth.type === "oauth" && (saved || s.auth.credential === "configured")) menu.push(button(t("capabilities.button.sign_out"), "sign-out", "capabilities.server.signOut", at, { danger: true }));
  if (s.auth.type !== "none" && s.auth.type !== "oauth") {
    const set = button(saved ? t("capabilities.button.replace_credential") : t("capabilities.button.set_credential"), "key", "capabilities.server.setCredential", at, { primary: usable && s.trust === "trusted" && !saved && s.auth.credential !== "configured" });
    primary.push(set);
    if (saved) menu.push(button(t("capabilities.button.clear_credential"), "trash", "capabilities.server.clearCredential", at, { danger: true }));
  }
  primary.push(button(t("capabilities.button.open_source"), "go-to-file", "capabilities.server.openSource", at));
  menu.unshift(
    button(t("capabilities.button.edit"), "edit", "capabilities.server.edit", at),
    ...(s.scope === "projectLocal" ? [] : [button(t("capabilities.button.override"), "copy", "capabilities.server.override", at)]),
    // Under the session overlay the file's switch cannot be read from the state, and would not lift the overlay.
    ...(s.sessionDisabled ? [] : [s.state === "disabled" ? button(t("capabilities.button.enable"), "check", "capabilities.server.enable", at) : button(t("capabilities.button.disable"), "circle-slash", "capabilities.server.disable", at)]),
    button(t("capabilities.button.remove"), "trash", "capabilities.server.remove", at, { danger: true }),
  );
  return [{ t: "buttons", label: t("capabilities.server.actions"), items: primary, menu }];
}

function serverBanners(s: CapServer): Block[] {
  const out: Block[] = [];
  const banner = (tone: Tone, icon: string, title: string, text: string): void => { out.push({ t: "banner", tone, icon, title, text }); };
  if (s.state === "invalid") banner("error", "error", t("capabilities.banner.invalid"), t("capabilities.banner.invalid_text"));
  if (s.health === "incompatible") banner("error", "error", t("capabilities.banner.incompatible"), t("capabilities.banner.incompatible_text", { version: PROTOCOL_VERSION }));
  if (s.state === "effective" && s.trust === "changed") banner("warn", "shield", t("capabilities.banner.changed"), t("capabilities.banner.changed_text"));
  if (s.state === "effective" && s.trust === "untrusted") banner("warn", "shield", t("capabilities.banner.untrusted"), t("capabilities.banner.untrusted_text"));
  if (s.health === "authRequired") banner("warn", "key", t("capabilities.banner.auth"), s.auth.type === "oauth" ? t("capabilities.banner.auth_oauth_text") : t("capabilities.banner.auth_text"));
  return out;
}

const sourceWords = (source: CapServer["source"]): string => `${scopeWord(source.scope)} · ${source.path}${source.pointer ? ` · ${source.pointer}` : ""}`;

function lockWord(st: UiState, s: CapServer): string {
  const lock = st.capSecrets?.locks?.find((l) => l.id === s.id && l.scope === s.scope && l.root === (s.scope === "global" ? undefined : s.root));
  if (!lock) return t("capabilities.fact.none");
  return [lock.package ?? "", lock.definitionDigest, lock.definitionDigest === s.digest ? "" : t("capabilities.lock.differs")].filter(Boolean).join(" · ");
}

const MAX_ITEM_ROWS = 50;

/** What the definition asks for (declared) and what is offered now (effective), by permission category. */
function permissionFacts(st: UiState, s: CapServer): { k: string; v: string }[] {
  const r = s.review;
  const declared = [
    ...(r?.toolCategories ?? []).map(([name, category]) => `${name}: ${category}`),
    ...(r && r.include.length > 0 ? [t("capabilities.detail.include", { names: r.include.join(", ") })] : []),
    ...(r && r.exclude.length > 0 ? [t("capabilities.detail.exclude", { names: r.exclude.join(", ") })] : []),
  ];
  const counts = new Map<string, number>();
  for (const tool of st.capTools?.tools ?? []) if (tool.alias === s.alias && tool.visible) counts.set(tool.category, (counts.get(tool.category) ?? 0) + 1);
  const none = t("capabilities.fact.none");
  return [
    { k: t("capabilities.fact.declared"), v: declared.length > 0 ? clean(declared.join("; "), 400) : none },
    { k: t("capabilities.fact.effective"), v: counts.size > 0 ? clean([...counts].map(([category, n]) => `${category} ${n}`).join(" · "), 200) : none },
  ];
}

/** Prompts and resources of one server. Their names and descriptions are the server's own, untrusted text. */
function serverItems(st: UiState, s: CapServer): Block[] {
  if (s.counts.prompts === 0 && s.counts.resources === 0) return [];
  if (!st.capItems) return [unavailable(t("capabilities.items.heading"), st.capItemsError)];
  const table = (label: string, head: string[], rows: string[][]): Block[] => (rows.length === 0 ? [] : [
    { t: "heading", text: `${label} · ${rows.length}`, level: 3 },
    { t: "table", label, head, rows: rows.slice(0, MAX_ITEM_ROWS) },
    ...(rows.length > MAX_ITEM_ROWS ? [{ t: "text", small: true, text: t("capabilities.tools.partial", { shown: MAX_ITEM_ROWS }) } satisfies Block] : []),
  ]);
  return [
    ...table(t("capabilities.fact.prompts"), [t("capabilities.items.name"), t("capabilities.items.arguments"), t("capabilities.items.description")],
      st.capItems.prompts.filter((p) => p.alias === s.alias).map((p) => [p.name, p.arguments.join(", "), clean(p.description, 180)])),
    ...table(t("capabilities.fact.resources"), [t("capabilities.items.name"), t("capabilities.items.uri"), t("capabilities.items.description")],
      st.capItems.resources.filter((r) => r.alias === s.alias).map((r) => [r.name, r.uri, clean([r.mimeType, r.description].filter(Boolean).join(" · "), 180)])),
  ];
}

function serverDetail(st: UiState, s: CapServer): Block[] {
  const saved = st.capSecrets?.saved.includes(s.alias) === true;
  const issue = st.capSecrets?.issues.find((i) => i.alias === s.alias);
  const facts: { k: string; v: string }[] = [
    { k: t("capabilities.fact.transport"), v: transportWord(s.transport) },
    { k: t("capabilities.fact.target"), v: s.target },
    { k: t("capabilities.fact.runs_on"), v: t("capabilities.fact.workspace_host") },
    ...(s.transport === "stdio" ? [{ k: t("capabilities.fact.cwd"), v: s.review?.cwd ? clean(s.review.cwd, 240) : t("capabilities.fact.cwd_root") }] : []),
    { k: t("capabilities.fact.scope"), v: scopeWord(s.scope) },
    { k: t("capabilities.fact.source"), v: sourceWords(s.source) },
    { k: t("capabilities.fact.shadowed"), v: s.shadowed.length > 0 ? s.shadowed.map(sourceWords).join("; ") : t("capabilities.fact.none") },
    { k: t("capabilities.fact.definition"), v: stateBadge(s.state).label },
    { k: t("capabilities.fact.trust"), v: trustWord(s.trust) },
    // The gateway's reason is detail for the owner; where trust or the switch already says why, it would only repeat it in English.
    { k: t("capabilities.fact.health"), v: s.reason && (s.state === "invalid" || (s.state === "effective" && s.trust === "trusted")) ? `${healthBadge(s.health).label} · ${clean(s.reason, 240)}` : healthBadge(s.health).label },
    { k: t("capabilities.fact.auth"), v: authWord(s, saved) },
    ...permissionFacts(st, s),
    ...(s.sessionDisabled ? [{ k: t("capabilities.fact.session"), v: t("capabilities.session.badge") }] : []),
    { k: t("capabilities.fact.protocol"), v: PROTOCOL_VERSION },
    { k: t("capabilities.fact.tools"), v: String(s.counts.tools) },
    { k: t("capabilities.fact.resources"), v: String(s.counts.resources) },
    { k: t("capabilities.fact.prompts"), v: String(s.counts.prompts) },
    { k: t("capabilities.fact.digest"), v: s.digest || t("capabilities.fact.none") },
    { k: t("capabilities.fact.lock"), v: lockWord(st, s) },
    ...(s.checkedAtUnixMs !== undefined ? [{ k: t("capabilities.fact.checked"), v: new Date(s.checkedAtUnixMs).toISOString() }] : []),
  ];
  return [
    { t: "heading", text: s.alias, level: 3 },
    { t: "status", status: serverBadge(s) },
    ...serverBanners(s),
    ...(issue ? [{ t: "banner", tone: "warn", icon: "warning", title: t("capabilities.credential.problem"), text: clean(issue.why, 240) } satisfies Block] : []),
    ...serverButtons(s, saved),
    { t: "copy", label: t("capabilities.fact.identifier"), text: s.alias },
    { t: "facts", items: facts },
    ...serverItems(st, s),
  ];
}

function serversTab(st: UiState, snapshot: CapSnapshot, v: CapView): Block[] {
  if (snapshot.servers.length === 0) {
    return [{ t: "card", tone: "neutral", icon: "server-environment", title: t("capabilities.servers.empty"), text: t("capabilities.servers.empty_text"), buttons: [button(t("capabilities.button.add"), "add", "capabilities.server.add", undefined, { primary: true }), button(t("capabilities.button.import"), "cloud-download", "capabilities.server.import")] }];
  }
  const open = snapshot.servers.find((s) => s.alias === v.capSelected);
  const shown = open ?? snapshot.servers[0]!;
  const rows: Row[] = snapshot.servers.map((s) => ({
    id: `server.${s.alias}`,
    icon: s.transport === "stdio" ? "terminal" : "globe",
    title: s.alias,
    text: [transportWord(s.transport), scopeWord(s.scope), s.state === "effective" && s.health === "ready" ? t("capabilities.servers.tool_count", { count: s.counts.tools }) : ""].filter(Boolean).join(" · "),
    status: serverBadge(s),
    selected: s.alias === shown.alias,
    go: { label: t("capabilities.servers.details", { name: s.alias }), action: "ui.capabilities.select", target: s.alias },
  }));
  return [{
    t: "split", label: t("capabilities.tab.servers"), primary: [{ t: "rows", label: t("capabilities.tab.servers"), items: rows }], detail: serverDetail(st, shown),
    ...(open ? { detailKey: open.alias } : {}), ...(v.reveal !== undefined ? { reveal: v.reveal } : {}),
  }];
}

const matches = (query: string, ...fields: string[]): boolean => query === "" || fields.some((f) => f.toLowerCase().includes(query));

const originWord = (origin: CapTool["origin"]): string =>
  origin === "native" ? t("capabilities.origin.native") : origin === "upstream" ? t("capabilities.origin.upstream") : origin === "custom" ? t("capabilities.origin.custom") : t("capabilities.origin.workflow");

const visibilityWord = (tool: CapTool): string =>
  tool.visible ? t("capabilities.visibility.visible") : tool.hiddenBy === "profile" ? t("capabilities.visibility.profile") : tool.hiddenBy === "sessionDisabled" ? t("capabilities.visibility.session") : t("capabilities.visibility.hidden");

function toolRow(tool: CapTool): Row {
  return {
    id: `tool.${tool.exposed}`,
    icon: "tools",
    title: tool.exposed,
    text: clean(tool.description, 220),
    aside: `${originWord(tool.origin)} · ${tool.category}`,
    ...(tool.visible ? {} : { status: badge(visibilityWord(tool), "neutral", "eye-closed") }),
    body: [
      { t: "facts", items: [
        { k: t("capabilities.tools.origin"), v: originWord(tool.origin) },
        ...(tool.alias ? [{ k: t("capabilities.tools.server"), v: tool.alias }, { k: t("capabilities.tools.original"), v: tool.original }] : []),
        { k: t("capabilities.tools.category"), v: tool.category },
        { k: t("capabilities.tools.visibility"), v: visibilityWord(tool) },
      ] },
      ...(tool.schema ? [{ t: "pre", label: t("capabilities.tools.schema"), text: tool.schema, collapsible: true } satisfies Block] : []),
      ...(tool.annotations ? [{ t: "pre", label: t("capabilities.tools.annotations"), text: tool.annotations, collapsible: true } satisfies Block] : []),
    ],
  };
}

function toolsTab(st: UiState, snapshot: CapSnapshot, v: CapView): Block[] {
  const blocks: Block[] = [{ t: "search", label: t("capabilities.tools.search"), value: v.capQuery }];
  if (!st.capTools) return [...blocks, unavailable(t("capabilities.tab.tools"), st.capToolsError)];
  const query = v.capQuery.trim().toLowerCase();
  const found = st.capTools.tools.filter((x) => matches(query, x.exposed, x.original, x.alias, x.description, x.category, originWord(x.origin), visibilityWord(x)));
  blocks.push({ t: "heading", text: t("capabilities.tools.heading", { count: found.length }), level: 2 },
    { t: "rows", label: t("capabilities.tab.tools"), items: found.slice(0, MAX_TOOL_ROWS).map(toolRow), empty: { title: t("capabilities.tools.empty"), text: t("capabilities.tools.empty_text") } });
  if (found.length > MAX_TOOL_ROWS || st.capTools.partial) blocks.push({ t: "text", small: true, text: t("capabilities.tools.partial", { shown: Math.min(found.length, MAX_TOOL_ROWS) }) });
  const offering = snapshot.servers.filter((s) => s.counts.resources > 0 || s.counts.prompts > 0);
  if (offering.length > 0) {
    blocks.push({ t: "heading", text: t("capabilities.tools.resources_heading"), level: 2 }, {
      t: "table", label: t("capabilities.tools.resources_heading"),
      head: [t("capabilities.tools.server"), t("capabilities.fact.resources"), t("capabilities.fact.prompts")],
      rows: offering.map((s) => [s.alias, String(s.counts.resources), String(s.counts.prompts)]),
    });
  }
  return blocks;
}

function definitionRow(d: CapDefinition, buttons: Button[] = []): Row {
  return {
    id: `def.${definitionKey(d)}`,
    icon: d.kind === "rule" ? "law" : d.kind === "prompt" ? "comment" : d.kind === "agent" ? "comment-discussion" : d.kind === "workflow" ? "git-merge" : d.kind === "profile" ? "filter" : d.kind === "bundle" ? "package" : d.kind === "plugin" ? "extensions" : "tools",
    title: d.exposed ?? d.name,
    text: [scopeWord(d.scope), d.source.path, clean(d.description, 180), d.shadowed.length > 0 ? t("capabilities.definitions.shadows", { count: d.shadowed.length }) : ""].filter(Boolean).join(" · "),
    status: d.state === "effective" && d.trust !== undefined && d.trust !== "trusted" ? badge(trustWord(d.trust), "warn", "shield") : stateBadge(d.state),
    buttons: [...buttons, button(t("capabilities.button.open_source"), "go-to-file", "capabilities.definition.open", definitionKey(d), { iconOnly: true })],
  };
}

function definitionGroup(snapshot: CapSnapshot, kind: CapKind, title: string, buttons: (d: CapDefinition) => Button[] = () => []): Block[] {
  const items = snapshot.definitions.filter((d) => d.kind === kind);
  return [
    { t: "heading", text: `${title} · ${items.length}`, level: 2 },
    { t: "rows", label: title, items: items.map((d) => definitionRow(d, buttons(d))), empty: { title: t("capabilities.definitions.empty"), text: t("capabilities.definitions.empty_text") } },
  ];
}

function definitionsTab(st: UiState, snapshot: CapSnapshot): Block[] {
  const skills = st.skills?.list ?? [];
  return [
    { t: "heading", text: `${t("presentation.pages.skills")} · ${skills.length}`, level: 2 },
    st.skills ? { t: "rows", label: t("presentation.pages.skills"), items: skills.map((s): Row => ({ id: `skill.${s.scope}.${s.name}`, icon: "book", title: plain(s.name, 80), text: [s.scope === "personal" ? t("capabilities.scope.personal") : s.scope === "project" ? t("capabilities.scope.project") : plain(s.scope, 50), clean(s.description, 180)].join(" · ") })), empty: { title: t("capabilities.definitions.empty"), text: t("capabilities.definitions.empty_text") } }
      : unavailable(t("presentation.pages.skills"), st.skillsError),
    ...definitionGroup(snapshot, "rule", t("capabilities.definitions.rules")),
    ...definitionGroup(snapshot, "prompt", t("capabilities.definitions.prompts")),
    ...definitionGroup(snapshot, "agent", t("capabilities.definitions.agents")),
    ...definitionGroup(snapshot, "plugin", t("capabilities.definitions.plugins")),
    { t: "text", small: true, text: t("capabilities.definitions.plugins_note") },
  ];
}

/** Trust or revoke for a custom tool or workflow from a project, which runs only when the owner trusts its digest. */
const trustButtons = (d: CapDefinition): Button[] =>
  d.state !== "effective" || d.trust === undefined ? []
    : d.trust === "trusted" ? [button(t("capabilities.button.revoke"), "circle-slash", "capabilities.definition.revoke", definitionKey(d))]
      : [button(t("capabilities.button.trust"), "shield", "capabilities.definition.trust", definitionKey(d), { primary: true })];

function profilesTab(snapshot: CapSnapshot): Block[] {
  const { active, byPrincipal, principals } = snapshot.profile;
  const callers = [...new Set([...principals, ...Object.keys(byPrincipal)])];
  return [
    { t: "status", status: badge(active === undefined ? t("capabilities.profile.none") : t("capabilities.profile.active", { name: active }), "neutral", "filter"), aside: t("capabilities.profile.never_grants") },
    ...(callers.length > 0 ? [{ t: "table", label: t("capabilities.profile.callers"), head: [t("capabilities.profile.caller"), t("capabilities.profile.column")], rows: callers.map((id) => [plain(id, 100), byPrincipal[id] ?? t("capabilities.profile.follows_default")]) } satisfies Block] : []),
    ...definitionGroup(snapshot, "profile", t("capabilities.definitions.profiles")),
    ...definitionGroup(snapshot, "tool", t("capabilities.definitions.tools"), trustButtons),
    ...definitionGroup(snapshot, "workflow", t("capabilities.definitions.workflows"), trustButtons),
  ];
}

function bundlesTab(st: UiState, snapshot: CapSnapshot): Block[] {
  const installed: Row[] = (st.capSecrets?.bundles ?? []).map((b) => ({
    id: `installed.${bundleKey(b)}`,
    icon: "package",
    title: b.name,
    text: [scopeWord(b.scope), t("capabilities.bundle.files", { count: Object.keys(b.files).length })].join(" · "),
    buttons: [button(t("capabilities.button.remove_bundle"), "trash", "capabilities.bundle.remove", bundleKey(b), { danger: true })],
  }));
  return [
    ...(installed.length > 0 ? [{ t: "heading", text: `${t("capabilities.bundle.installed")} · ${installed.length}`, level: 2 } satisfies Block, { t: "rows", label: t("capabilities.bundle.installed"), items: installed } satisfies Block] : []),
    ...definitionGroup(snapshot, "bundle", t("capabilities.definitions.bundles"), (d) => [button(t("capabilities.button.apply"), "package", "capabilities.bundle.apply", definitionKey(d), d.state === "invalid" ? { disabledReason: t("capabilities.state.invalid") } : {})]),
    { t: "card", tone: "neutral", icon: "search", title: t("capabilities.catalog.card"), text: t("capabilities.catalog.card_text"), button: button(t("capabilities.button.search_catalog"), "search", "capabilities.catalog.search") },
  ];
}

const OVERVIEW_SCOPES = ["global", "project", "projectLocal"] as const;
const MAX_ATTENTION = 50;

function kindWord(kind: CapKind): string {
  switch (kind) {
    case "rule": return t("capabilities.definitions.rules");
    case "prompt": return t("capabilities.definitions.prompts");
    case "agent": return t("capabilities.definitions.agents");
    case "tool": return t("capabilities.definitions.tools");
    case "workflow": return t("capabilities.definitions.workflows");
    case "profile": return t("capabilities.definitions.profiles");
    case "bundle": return t("capabilities.definitions.bundles");
    case "plugin": return t("capabilities.definitions.plugins");
  }
}

/** What keeps a server from working, or undefined when nothing needs the person. */
function serverProblem(s: CapServer): string | undefined {
  if (s.state === "invalid") return t("capabilities.banner.invalid_text");
  if (s.state !== "effective" || s.sessionDisabled) return undefined;
  if (s.trust === "changed") return t("capabilities.banner.changed_text");
  if (s.trust === "untrusted") return t("capabilities.banner.untrusted_text");
  if (s.health === "authRequired") return s.auth.type === "oauth" ? t("capabilities.banner.auth_oauth_text") : t("capabilities.banner.auth_text");
  if (s.health === "incompatible") return t("capabilities.banner.incompatible_text", { version: PROTOCOL_VERSION });
  if (s.health === "failed" || s.health === "degraded") return s.reason ? clean(s.reason, 240) : healthBadge(s.health).label;
  return undefined;
}

function attention(st: UiState, snapshot: CapSnapshot): Row[] {
  const review = t("capabilities.overview.review");
  const rows: Row[] = [];
  for (const s of snapshot.servers) {
    const why = serverProblem(s);
    if (why !== undefined) rows.push({ id: `attention.server.${s.alias}`, icon: "server-environment", title: s.alias, text: why, status: serverBadge(s), go: { label: t("capabilities.servers.details", { name: s.alias }), action: "ui.capabilities.select", target: s.alias } });
  }
  for (const d of snapshot.definitions) {
    const untrusted = d.state === "effective" && d.trust !== undefined && d.trust !== "trusted";
    if (d.state !== "invalid" && !untrusted) continue;
    const tab = d.kind === "tool" || d.kind === "workflow" || d.kind === "profile" ? "profiles" : d.kind === "bundle" ? "bundles" : "definitions";
    rows.push({ id: `attention.${definitionKey(d)}`, icon: "warning", title: d.exposed ?? d.name, text: `${kindWord(d.kind)} · ${d.source.path}`, status: untrusted ? badge(trustWord(d.trust!), "warn", "shield") : stateBadge(d.state), go: { label: review, action: "ui.capabilities.tab", target: tab } });
  }
  for (const issue of st.capSecrets?.issues ?? []) rows.push({ id: `attention.credential.${issue.alias}`, icon: "key", title: issue.alias, text: clean(issue.why, 240), status: badge(t("capabilities.credential.problem"), "warn", "warning"), go: { label: review, action: "ui.capabilities.select", target: issue.alias } });
  const errors = snapshot.diagnostics.filter((d) => d.severity === "error").length;
  if (errors > 0) rows.push({ id: "attention.diagnostics", icon: "error", title: t("common.diagnostics"), text: t("capabilities.overview.errors", { count: errors }), status: badge(t("capabilities.severity.error"), "error", "error"), go: { label: review, action: "ui.capabilities.tab", target: "diagnostics" } });
  return rows;
}

function overviewTab(st: UiState, snapshot: CapSnapshot): Block[] {
  const rows = [
    [t("capabilities.tab.servers"), snapshot.servers] as const,
    ...DEFINITION_KINDS.map((kind) => [kindWord(kind), snapshot.definitions.filter((d) => d.kind === kind)] as const),
  ].filter(([, all]) => all.length > 0).map(([label, all]) => [
    label,
    ...OVERVIEW_SCOPES.map((scope) => String(all.filter((x) => x.scope === scope && x.state === "effective").length)),
    String(all.filter((x) => x.state === "disabled").length),
    String(all.filter((x) => x.state === "invalid").length),
  ]);
  const needs = attention(st, snapshot);
  return [
    { t: "heading", text: t("capabilities.overview.attention"), level: 2 },
    { t: "rows", label: t("capabilities.overview.attention"), items: needs.slice(0, MAX_ATTENTION), empty: { title: t("capabilities.overview.healthy"), text: t("capabilities.overview.healthy_text") } },
    ...(needs.length > MAX_ATTENTION ? [{ t: "text", small: true, text: t("capabilities.tools.partial", { shown: MAX_ATTENTION }) } satisfies Block] : []),
    { t: "heading", text: t("capabilities.overview.counts"), level: 2 },
    rows.length === 0 ? { t: "text", text: t("capabilities.definitions.empty") } : { t: "table", label: t("capabilities.overview.counts"), head: [t("capabilities.overview.type"), ...OVERVIEW_SCOPES.map(scopeWord), t("capabilities.state.disabled"), t("capabilities.state.invalid")], rows },
  ];
}

function diagnosticsTab(st: UiState, snapshot: CapSnapshot): Block[] {
  const words = { error: badge(t("capabilities.severity.error"), "error", "error"), warning: badge(t("capabilities.severity.warning"), "warn", "warning"), info: badge(t("capabilities.severity.info"), "neutral", "info") };
  const rows: Row[] = snapshot.diagnostics.map((d, i) => ({
    id: `diag.${i}`,
    icon: words[d.severity].icon,
    title: clean(d.message, 200),
    text: [d.code, d.path, d.pointer ?? ""].filter(Boolean).join(" · "),
    status: words[d.severity],
  }));
  for (const [i, issue] of (st.capSecrets?.issues ?? []).entries()) rows.push({ id: `diag.credential.${i}`, icon: "key", title: clean(issue.why, 200), text: issue.alias, status: words.warning });
  return [
    { t: "rows", label: t("common.diagnostics"), items: rows, empty: { title: t("capabilities.diagnostics.empty"), text: t("capabilities.diagnostics.empty_text") } },
    ...(snapshot.dropped > 0 ? [{ t: "banner", tone: "warn", icon: "warning", title: t("capabilities.diagnostics.dropped", { count: snapshot.dropped }) } satisfies Block] : []),
    { t: "facts", items: [{ k: t("capabilities.fact.revision"), v: snapshot.revision }, { k: t("capabilities.fact.protocol"), v: PROTOCOL_VERSION }] },
    { t: "buttons", label: t("common.diagnostics"), items: [{ label: t("capabilities.button.call_history"), icon: "pulse", route: "tools.activity", link: true }, button(t("capabilities.button.exclude_local"), "git-commit", "capabilities.excludeLocal"), button(t("capabilities.button.refresh"), "refresh", "data.refresh")] },
  ];
}

const unavailable = (what: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.unavailable", { what }), text: why ? clean(why, 200) : t("presentation.pages.the_host_has_not_answered_yet") });

export function capabilitiesHead(st: UiState, tab: CapTab): PageHead | undefined {
  switch (tab) {
    case "overview": return undefined;
    case "servers": return { buttons: [button(t("capabilities.button.add"), "add", "capabilities.server.add", undefined, { primary: true }), button(t("capabilities.button.import"), "cloud-download", "capabilities.server.import")] };
    case "profiles": return { buttons: [button(t("capabilities.button.select_profile"), "filter", "capabilities.profile.select", undefined, st.capSnapshot ? {} : { disabledReason: t("presentation.pages.the_host_has_not_answered_yet") })] };
    case "bundles": return { buttons: [button(t("capabilities.button.apply_file"), "package", "capabilities.bundle.applyFile")] };
    case "tools":
    case "definitions":
    case "diagnostics": return undefined;
  }
}

export function capabilitiesBlocks(st: UiState, v: CapView): Block[] {
  const snapshot = st.capSnapshot;
  const counts: Partial<Record<CapTab, number>> = snapshot ? { servers: snapshot.servers.length, diagnostics: snapshot.diagnostics.length } : {};
  const tabs: Block = { t: "filters", tabs: true, label: t("capabilities.sections"), items: CAP_TABS.map((id) => ({ label: tabLabel(id), action: "ui.capabilities.tab" as const, target: id, active: id === v.capTab, ...(counts[id] !== undefined ? { count: counts[id] } : {}) })) };
  const off: Block[] = st.capSecrets?.enabled === false ? [{ t: "banner", tone: "warn", icon: "circle-slash", title: t("capabilities.off.title"), text: t("capabilities.off.text") }] : [];
  if (!snapshot) return [tabs, ...off, unavailable(t("presentation.pages.capabilities"), st.capSnapshotError)];
  const body = ((): Block[] => {
    switch (v.capTab) {
      case "overview": return overviewTab(st, snapshot);
      case "servers": return serversTab(st, snapshot, v);
      case "tools": return toolsTab(st, snapshot, v);
      case "definitions": return definitionsTab(st, snapshot);
      case "profiles": return profilesTab(snapshot);
      case "bundles": return bundlesTab(st, snapshot);
      case "diagnostics": return diagnosticsTab(st, snapshot);
    }
  })();
  return [tabs, ...off, ...body];
}
