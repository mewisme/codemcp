// The live activity panel behind the header's status chip: gateway, workspace, permission mode, connection, sign-in,
// running work and pending decisions. A value the extension could not read is said to be unknown; it is never shown as fine.
import type { UiState } from "../models.js";
import { t } from "../../i18n.js";
import type { Button, Route } from "./actions.js";
import type { Activity, ActivityRow, Tone } from "./blocks.js";
import { currentMode, oauthView } from "./oauth-page.js";
import type { Topic } from "./store.js";
import { approvalsWaiting, connectionSummaries, gatewaySummary, operationsView, policyView, workspaceSummary } from "./selectors.js";
import { titleOf } from "./titles.js";

/** The topics the chip and its panel are built from; watched on every page so the collapsed warning stays true. */
export const ACTIVITY_TOPICS: readonly Topic[] = ["info", "operations", "policy", "approvals", "oauth", "plans", "telegram"];

type Value = Pick<ActivityRow, "value" | "tone" | "icon"> & { detail?: string | undefined; route?: Route };

const ICONS: Record<Tone, string> = { ok: "pass", warn: "warning", error: "error", neutral: "circle-outline" };
const say = (value: string, tone: Tone = "neutral", detail?: string): Value => ({ value, tone, icon: ICONS[tone], ...(detail ? { detail } : {}) });
const unknown = (detail?: string): Value => ({ ...say(t("common.unknown_2"), "neutral", detail), icon: "question" });
const checking = (): Value => ({ ...say(t("common.checking")), icon: "sync" });

const isAttached = (st: UiState): boolean => st.snapshot.companion.state === "connected" && st.snapshot.link.state === "attached";

function connection(st: UiState): Value {
  if (!isAttached(st)) return unknown();
  const on = connectionSummaries(st.snapshot).filter((c) => c.health === "connected" || c.health === "degraded" || c.health === "blocked");
  const bad = on.find((c) => c.health === "blocked") ?? on.find((c) => c.health === "degraded");
  if (bad) return say(`${bad.title}: ${bad.status}`, bad.health === "blocked" ? "error" : "warn", bad.detail);
  return on.length === 0 ? say(t("presentation.activity_status.no_connection_on")) : say(on.map((c) => c.title).join(" · "), "ok");
}

function signIn(st: UiState): Value {
  if (!isAttached(st)) return unknown();
  const mode = currentMode(st);
  if (mode === "none") return say(t("presentation.activity_status.no_authentication"), "warn");
  if (mode === "bearer") return say(t("presentation.activity_status.bearer_token"), "ok");
  if (mode === "oauth") {
    const badge = oauthView(st).badge;
    return say(t("presentation.activity_status.oauth", { state: badge.label }), badge.tone);
  }
  return st.oauthError === undefined && st.infoError === undefined ? checking() : say(t("common.unavailable"), "warn");
}

function running(st: UiState): Value {
  const ops = operationsView(st);
  if (ops.state === "loading") return checking();
  if (ops.state === "unavailable") return unknown(ops.reason);
  const value = ops.running === 0 ? t("presentation.activity_status.nothing_running") : t("presentation.activity_status.operations", { count: ops.running });
  if (ops.unknown > 0) return say(value, "error", t("presentation.pages_core.operations_have_an_unknown_outcome", { count: ops.unknown }));
  return ops.hostAnswered ? say(value) : say(value, "warn", t("presentation.activity_status.may_be_incomplete"));
}

function decisions(st: UiState): Value {
  if (!isAttached(st)) return unknown();
  const approvals = approvalsWaiting(st);
  const consents = oauthView(st).pending;
  const plans = st.plans?.filter((p) => p.status === "in_review" && !p.archived).length ?? 0;
  const pairings = st.telegram?.counts.pending ?? 0;
  const parts: { count: number; text: string; route: Route }[] = [
    { count: approvals, text: t("presentation.activity_status.approvals", { count: approvals }), route: "operations" },
    { count: consents, text: t("presentation.activity_status.connections", { count: consents }), route: "authentication" },
    { count: plans, text: t("presentation.activity_status.plans", { count: plans }), route: "plans" },
    { count: pairings, text: t("presentation.activity_status.pairings", { count: pairings }), route: "telegram" },
  ];
  const waiting = parts.filter((p) => p.count > 0);
  // A source that failed to answer may hide a request: "nothing" is only said when every source was read.
  const failed = st.gatewayApprovalsError !== undefined || st.oauthError !== undefined || st.plansError !== undefined || st.telegramError !== undefined;
  const unread = failed ? t("presentation.activity_status.some_unread") : undefined;
  const first = waiting[0];
  if (first) {
    const total = waiting.reduce((n, p) => n + p.count, 0);
    const detail = [waiting.map((p) => p.text).join(" · "), unread].filter((x) => x !== undefined).join(". ");
    return { ...say(t("presentation.activity_status.waiting", { count: total }), "warn", detail), icon: "bell", route: first.route };
  }
  if (failed) return unknown(unread);
  return st.gatewayApprovals === undefined || st.oauth === undefined ? checking() : say(t("presentation.activity_status.nothing_waiting"));
}

export function activityOf(st: UiState): Activity {
  const g = gatewaySummary(st.snapshot);
  const w = workspaceSummary(st.snapshot);
  const pv = policyView(st);
  const row = (id: ActivityRow["id"], label: string, route: Route, v: Value): ActivityRow => ({ id, label, route, ...v }) as ActivityRow;
  const mode: Value = pv.state === "ready"
    ? say(pv.label, pv.fullControl ? "warn" : "neutral", st.features.trusted ? undefined : t("ui.models.untrusted_commands_and_edits_are_disabled"))
    : pv.state === "loading" ? checking() : unknown(pv.reason);
  const rows: ActivityRow[] = [
    row("gateway", t("common.gateway"), g.health === "connected" ? "connections" : "diagnostics", { value: g.status, tone: g.tone, icon: g.health === "connected" ? "pass" : g.icon, ...(g.health === "connected" || !g.detail ? {} : { detail: g.detail }) }),
    row("workspace", t("common.workspace"), "overview", { value: `${w.title} · ${w.status}`, tone: w.tone, icon: "folder", ...(w.health === "connected" || !w.detail ? {} : { detail: w.detail }) }),
    row("mode", t("common.permissions"), "permissions", mode),
    row("connection", t("presentation.activity_status.connection"), "connections", connection(st)),
    row("auth", t("presentation.activity_status.sign_in"), "authentication", signIn(st)),
    row("running", t("presentation.activity_status.running"), "operations", running(st)),
    row("decisions", t("presentation.activity_status.decisions"), "operations", decisions(st)),
  ];
  // The collapsed chip says the worst thing: a gateway that is not ready, else the first failure, else that it is ready.
  const failure = rows.find((r) => r.tone === "error");
  const trigger = g.health !== "connected" || !failure
    ? { status: g.status, tone: g.tone, icon: g.health === "connected" ? "pass" : g.icon }
    : { status: `${failure.label}: ${failure.value}`, tone: failure.tone, icon: failure.icon };
  const activate = w.actions.find((a) => a.primary === true);
  const links: Button[] = [
    { label: t("common.permissions"), icon: "shield", route: "permissions" },
    { label: t("presentation.activity_status.sign_in_link"), icon: "key", route: "authentication" },
    { label: titleOf("diagnostics"), icon: "debug-alt", route: "diagnostics" },
  ];
  return {
    trigger,
    ...(pv.state === "ready" && pv.fullControl ? { elevated: t("presentation.activity_status.elevated", { mode: pv.label }) } : {}),
    // Failing rows come first; the others keep their fixed order.
    rows: [...rows.filter((r) => r.tone === "error"), ...rows.filter((r) => r.tone !== "error")],
    ...(activate ? { activate } : {}),
    links,
  };
}
