// The one source of per-channel facts (Local, OpenAI, Cloudflare Named, Cloudflare Quick) for Overview, Connections, the
// sidebar, Diagnostics and the activity panel. All four channels are always listed, in this order, so one that fails or
// cannot be read never hides the others. Words and actions come from `connectionSummaries`; this adds the state.
// A connected connector says nothing about whether the public URL is reachable from outside.
import { t } from "../../i18n.js";
import type { Health, UiState } from "../models.js";
import type { Snapshot } from "../status.js";
import type { Button } from "./actions.js";
import type { Tone } from "./blocks.js";
import type { ConnTab } from "./connections-page.js";
import { attached, connectionSummaries, type Summary } from "./selectors.js";

/** `off` was turned off on purpose, `unconfigured` was never set up, `stale` is the last answer the gateway did not renew, `unavailable` could not be read. */
export type ChannelState = "active" | "off" | "degraded" | "blocked" | "unconfigured" | "stale" | "unavailable";
export type ChannelId = Exclude<ConnTab, "overview">;

export interface ChannelFact {
  id: ChannelId;
  /** The id of the matching `connectionSummaries` entry and diagnostics check. */
  summaryId: "local" | "openai" | "cloudflare-named" | "cloudflare-quick";
  name: string;
  state: ChannelState;
  /** The short status word to show, already localized. */
  status: string;
  detail?: string;
  tone: Tone;
  icon: string;
  health: Health;
  /** The first button is the primary next step. */
  actions: Button[];
  /** Opens this channel's tab of the Connections page. */
  open: Button;
}

export const CHANNEL_IDS: readonly ChannelId[] = ["local", "openai", "named", "quick"];
const SUMMARY_IDS: Record<ChannelId, ChannelFact["summaryId"]> = { local: "local", openai: "openai", named: "cloudflare-named", quick: "cloudflare-quick" };

const name = (id: ChannelId): string =>
  id === "local" ? t("common.local_mcp") : id === "openai" ? t("presentation.connections_page.openai") : id === "named" ? t("presentation.connections_page.cloudflare_named") : t("presentation.connections_page.cloudflare_quick");

const LOOK: Record<ChannelState, { tone: Tone; icon: string }> = {
  active: { tone: "ok", icon: "pass" },
  off: { tone: "neutral", icon: "circle-outline" },
  degraded: { tone: "warn", icon: "warning" },
  blocked: { tone: "error", icon: "error" },
  unconfigured: { tone: "neutral", icon: "gear" },
  stale: { tone: "warn", icon: "watch" },
  unavailable: { tone: "neutral", icon: "question" },
};

const STATE_OF: Record<Health, ChannelState> = { connected: "active", degraded: "degraded", blocked: "blocked", inactive: "off", notConfigured: "unconfigured", unsupported: "unavailable" };

function fact(s: Snapshot, id: ChannelId, summary: Summary | undefined): ChannelFact {
  const summaryId = SUMMARY_IDS[id];
  const open: Button = { label: name(id), action: "ui.connections.tab", target: id };
  const base = { id, summaryId, name: name(id), open };
  // Nothing is assumed: without an attached gateway, or without a report for this channel, it is unavailable.
  if (!attached(s) || !summary) {
    return { ...base, state: "unavailable", status: t("common.unavailable"), ...LOOK.unavailable, health: "degraded", actions: [] };
  }
  const stale = id === "local" ? s.localHttp?.stale === true : id !== "openai" && s.cloudflare?.stale === true;
  const state = stale ? "stale" : STATE_OF[summary.health];
  // The local endpoint that is on reads "Ready" on every surface; its detail says it is for this machine only.
  const word = id === "local" && summary.health === "connected" ? t("common.ready") : summary.status;
  const status = state === "stale" ? t("presentation.channels.last_known", { status: word })
    // A configured quick tunnel that has stopped is off, whatever its summary word says.
    : state === "off" && id === "quick" ? t("common.off") : word;
  return { ...base, state, status, ...(summary.detail ? { detail: summary.detail } : {}), ...LOOK[state], health: summary.health, actions: summary.actions };
}

export function channelFacts(st: Pick<UiState, "snapshot">): ChannelFact[] {
  const s = st.snapshot;
  const summaries = connectionSummaries(s);
  return CHANNEL_IDS.map((id) => fact(s, id, summaries.find((x) => x.id === SUMMARY_IDS[id])));
}

/** The order the states are counted in, so the same channels always read the same way. */
const COUNT_ORDER: readonly ChannelState[] = ["active", "degraded", "blocked", "stale", "unavailable", "off", "unconfigured"];

export interface ChannelCount { state: ChannelState; count: number; text: string }

export function channelCounts(facts: readonly Pick<ChannelFact, "state">[]): ChannelCount[] {
  return COUNT_ORDER.flatMap((state) => {
    const count = facts.filter((f) => f.state === state).length;
    return count === 0 ? [] : [{ state, count, text: countText(state, count) }];
  });
}

function countText(state: ChannelState, count: number): string {
  switch (state) {
    case "active": return t("presentation.channels.count_active", { count });
    case "off": return t("presentation.channels.count_off", { count });
    case "degraded": return t("presentation.channels.count_degraded", { count });
    case "blocked": return t("presentation.channels.count_blocked", { count });
    case "unconfigured": return t("presentation.channels.count_unconfigured", { count });
    case "stale": return t("presentation.channels.count_stale", { count });
    case "unavailable": return t("presentation.channels.count_unavailable", { count });
  }
}

/** One badge for a group of channels: every state with its count; the tone is the worst one present. */
export function channelBadge(facts: readonly Pick<ChannelFact, "state">[]): { label: string; tone: Tone; icon: string } {
  const counts = channelCounts(facts);
  const has = (...states: ChannelState[]): boolean => counts.some((c) => states.includes(c.state));
  const look = has("blocked") ? LOOK.blocked : has("degraded", "stale") ? LOOK.degraded : has("active") && !has("unavailable") ? LOOK.active : has("unavailable") ? LOOK.unavailable : LOOK.off;
  return { label: counts.map((c) => c.text).join(" · "), ...look };
}
