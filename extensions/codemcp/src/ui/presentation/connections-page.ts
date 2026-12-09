// The Connections page: how an MCP client or a hosted service reaches CodeMCP. One row per transport (OpenAI Secure Tunnel,
// Cloudflare Named, Cloudflare Quick, Local MCP) with its real state, and one detail screen each with the form that edits it.
// Sign-in for MCP clients (OAuth) is not here: it lives under Authentication. Every state word comes from the gateway's own
// answer; nothing is shown as verified that was only configured.
import type { UiState } from "../models.js";
import type { CfSlotView } from "../cloudflare.js";
import type { Block, Forms, Item } from "./blocks.js";
import { plain } from "./copy.js";
import { noAuthBanner } from "./oauth-page.js";
import { connectionSummaries, type Summary } from "./selectors.js";

export const CONN_TABS = ["overview", "openai", "named", "quick", "local"] as const;
export type ConnTab = (typeof CONN_TABS)[number];
export const isConnTab = (v: unknown): v is ConnTab => typeof v === "string" && (CONN_TABS as readonly string[]).includes(v);
const LABELS: Record<ConnTab, string> = { overview: "Overview", openai: "OpenAI", named: "Cloudflare Named", quick: "Cloudflare Quick", local: "Local MCP" };
const SUMMARY_ID: Record<Exclude<ConnTab, "overview">, string> = { openai: "openai", named: "cloudflare-named", quick: "cloudflare-quick", local: "local" };

/** The forms a tab edits (the host resolves exactly these while the tab is shown). */
export const FORM_OF_TAB: Partial<Record<ConnTab, string>> = { openai: "connection.openai", named: "connection.named", local: "connection.local" };

/** The Dashboard route example. A hint for the Cloudflare Dashboard only: the native connector answers requests in the gateway and never dials it. */
export const DASHBOARD_SERVICE_HINT = "http://127.0.0.1:53138";

const tabs = (tab: ConnTab): Block => ({ t: "filters", label: "Connections", items: CONN_TABS.map((id) => ({ label: LABELS[id], action: "ui.connections.tab" as const, target: id, active: id === tab })) });

function banner(s: Summary | undefined): Block[] {
  return s ? [{ t: "banner", tone: s.tone, icon: s.icon, title: `${s.title}: ${s.status}`, ...(s.detail ? { text: s.detail } : {}) }] : [];
}

/** The word for the Named Tunnel's real state, kept apart from "the public app works": the connector can be ready while nothing was tried end to end. */
export function namedStateWord(c: { namedEnabled: boolean; hasNamedToken: boolean; blocker?: string | undefined; stale?: boolean | undefined; named: CfSlotView }): string {
  if (c.stale === true && c.named.state === undefined) return "Unavailable (the gateway did not answer)";
  if (!c.namedEnabled) return c.hasNamedToken ? "Configured, off" : "Not set up";
  if (c.blocker) return "Needs attention";
  switch (c.named.state) {
    case "ready": return c.named.routesReady === true ? "Ready (connector registered, routes received)" : "Waiting for remote configuration";
    case "waiting_for_remote_config": return "Waiting for remote configuration";
    case "auth_failed": return "Auth failed (token refused)";
    case "failed": return "Unavailable (failed)";
    case "retrying": return "Connecting (retrying)";
    case "connecting": return "Connecting";
    case "stopping": case "stopped": return "Stopped";
    case undefined: return "Configured";
  }
}

function overview(st: UiState): Block[] {
  const all = connectionSummaries(st.snapshot);
  const items: Item[] = all.flatMap((s) => {
    const tab = (Object.keys(SUMMARY_ID) as (keyof typeof SUMMARY_ID)[]).find((k) => SUMMARY_ID[k] === s.id);
    if (!tab) return [];
    return [{
      id: s.id, title: s.title, status: { label: s.status, tone: s.tone, icon: s.icon }, ...(s.detail ? { text: s.detail } : {}),
      select: { label: s.title, action: "ui.connections.tab", target: tab },
      actions: [{ label: s.health === "notConfigured" ? "Set up" : "Configure", icon: s.health === "notConfigured" ? "gear" : "edit", action: "ui.connections.tab", target: tab, primary: s.health === "notConfigured" }],
    }];
  });
  return [
    { t: "list", label: "Connections", items, empty: { title: "The gateway has not reported its connections", text: "Connections appear once the gateway is attached." } },
    { t: "buttons", label: "Related", items: [{ label: "Sign-in for MCP clients (OAuth)…", icon: "key", route: "authentication" }, { label: "Chat providers…", icon: "account", route: "providers" }] },
  ];
}

function openai(st: UiState, forms: Forms): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "openai");
  const o = st.snapshot.openai;
  const blocks: Block[] = [...banner(s)];
  if (o) blocks.push({ t: "facts", items: [
    { k: "Tunnel ID", v: o.tunnelId !== "" ? plain(o.tunnelId, 128) : "Not set" },
    { k: "API key", v: o.hasCredential ? "Stored (never shown)" : "Not stored" },
    { k: "Connection", v: o.state ?? (o.enabled ? "Not reported yet" : "Off") },
  ] });
  const form = forms.get("connection.openai");
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "buttons", label: "OpenAI tunnel actions", items: [
    { label: "Test connection", icon: "beaker", action: "openai.test", ...(o?.enabled === true ? {} : { disabledReason: "Turn the tunnel on and save first." }) },
    { label: "Reconnect", icon: "debug-restart", action: "openai.reconnect", ...(o?.enabled === true ? {} : { disabledReason: "Turn the tunnel on and save first." }) },
  ] });
  blocks.push({ t: "text", small: true, text: "The connection is outbound only. OpenAI authenticates with your API key; OAuth is not needed for it." });
  return blocks;
}

function named(st: UiState, forms: Forms): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "cloudflare-named");
  const c = st.snapshot.cloudflare;
  const form = forms.get("connection.named");
  const hostField = form?.fields.find((f) => f.id === "cloudflare.named.hostname");
  const configured = typeof hostField?.value === "string" ? hostField.value.trim() : "";
  const blocks: Block[] = [...banner(s)];
  if (c) {
    blocks.push({ t: "facts", items: [
      { k: "State", v: namedStateWord(c) },
      { k: "Tunnel token", v: c.hasNamedToken ? "Stored (never shown)" : "Not stored" },
      { k: "Cloudflare region", v: c.named.edgeLocation !== undefined ? plain(c.named.edgeLocation, 40) : "Not connected" },
      { k: "Route configuration from Cloudflare", v: c.named.routesReady === true ? "Received" : "Not received yet" },
      { k: "Hostname the gateway is serving", v: c.named.hostname !== undefined ? plain(c.named.hostname, 253) : "None" },
    ] });
    if (c.named.hostname !== undefined && configured !== "" && c.named.hostname.toLowerCase() !== configured.toLowerCase()) {
      blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "The running tunnel uses a different hostname", text: "The setting and what the gateway serves differ. Save again or use Reconnect so they match, and make the Dashboard route use the same hostname." });
    }
    if (c.named.lastError) blocks.push({ t: "banner", tone: "error", icon: "error", title: "Last connection error", text: plain(c.named.lastError, 240) });
  }
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "buttons", label: "Named tunnel actions", items: [{ label: "Reconnect", icon: "debug-restart", action: "cloudflare.named.reconnect", ...(c?.namedEnabled === true ? {} : { disabledReason: "Turn the Named Tunnel on and save first." }) }] });
  blocks.push({ t: "text", small: true, text: "Ready means the connector is registered and Cloudflare sent its routes. It does not prove that your public hostname answers end to end; try it from a client." });
  const guide: Block[] = configured === ""
    ? [{ t: "text", text: "Enter and save the public hostname to see the Dashboard route to create." }]
    : [
      { t: "steps", label: "Cloudflare Dashboard route", items: [
        "In the Cloudflare Dashboard open your tunnel and add a Public Hostname route.",
        "Hostname: use exactly the value below.",
        "Service: any HTTP value works. The example below is a compatibility hint only.",
      ] },
      { t: "copy", label: "Public hostname", text: configured },
      { t: "copy", label: "Service URL example (Dashboard hint only)", text: DASHBOARD_SERVICE_HINT },
      { t: "text", small: true, text: "CodeMCP answers Cloudflare requests inside the gateway. Nothing listens on this address and the connector never contacts it; it only has to be a valid value in the Dashboard." },
    ];
  blocks.push({ t: "disclosure", summary: "Cloudflare Dashboard route", open: configured !== "" && c?.named.routesReady !== true, blocks: guide });
  return blocks;
}

function quick(st: UiState): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "cloudflare-quick");
  const q = st.snapshot.cloudflare?.quick;
  const blocks: Block[] = [...banner(s)];
  blocks.push({ t: "facts", items: [
    { k: "State", v: q?.configured === true ? (q.state ?? "Starting").replace(/_/g, " ") : "Not running" },
    { k: "Temporary address", v: q?.url !== undefined ? plain(q.url, 200) : "None" },
  ] });
  blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "Development only", text: "Anyone who has the temporary address AND the access token can read files of the active workspace. It has no uptime guarantee, is read-only and does not offer OAuth." });
  blocks.push({ t: "buttons", label: "Quick tunnel actions", items: q?.configured === true
    ? [{ label: "Stop", icon: "debug-stop", action: "cloudflare.stopQuick", primary: true }]
    : [{ label: "Start…", icon: "play", action: "cloudflare.startQuick" }] });
  return blocks;
}

function local(st: UiState, forms: Forms): Block[] {
  const s = connectionSummaries(st.snapshot).find((x) => x.id === "local");
  const blocks: Block[] = [...banner(s)];
  const ban = noAuthBanner(st);
  if (ban) blocks.push(ban);
  const form = forms.get("connection.local");
  if (form) blocks.push({ t: "form", form });
  blocks.push({ t: "buttons", label: "Local MCP actions", items: s?.actions.filter((a) => a.action === "gateway.copyConnection") ?? [] });
  return blocks;
}

export function connectionsBlocks(st: UiState, tab: ConnTab, forms: Forms): Block[] {
  const body: Block[] = (() => {
    switch (tab) {
      case "overview": return overview(st);
      case "openai": return openai(st, forms);
      case "named": return named(st, forms);
      case "quick": return quick(st);
      case "local": return local(st, forms);
    }
  })();
  const ban = tab === "overview" ? noAuthBanner(st) : undefined;
  return [...(ban ? [ban] : []), tabs(tab), ...body];
}
