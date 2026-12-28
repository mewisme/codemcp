// The Overview page: what needs the reader first, then what is running, how the workspace is reached and what it runs on.
import { redactReport, type UiState } from "../models.js";
import { t } from "../../i18n.js";
import { plain, plainFull } from "./copy.js";
import { type Block, type PageHead, type Row } from "./blocks.js";
import { browserSummary, modeWords, operationsView, policyView, readiness, workspaceSummary, type Summary } from "./selectors.js";
import { channelFacts } from "./channels.js";
import { staleClientRows } from "./whats-new-page.js";
import { runRow } from "./subagent-page.js";
import { isActive } from "../subagent.js";
import { badge, operationsStatus, runtimesStatus } from "./common.js";

const MAX_IN_PROGRESS = 5;

export function overviewHead(st: UiState): PageHead {
  return {
    menu: {
      label: t("presentation.overview.workspace_actions"),
      items: [
        { label: t("presentation.overview.switch_workspace"), icon: "folder", action: "workspace.pick" },
        ...workspaceSummary(st.snapshot).actions.filter((a) => a.action === "workspace.deactivate"),
      ],
    },
  };
}

export function overview(st: UiState): Block[] {
  const r = readiness(st);
  const blocks: Block[] = [];

  const attention = r.attention;
  const gatewayDown = attention[0]?.id === "gateway";
  // The overall state is not covered by any item (a failing transport, or a gateway still starting): say it itself.
  if (!gatewayDown && (r.tone === "error" || (r.tone !== "ok" && attention.length === 0))) {
    blocks.push({ t: "card", tone: r.tone, icon: r.tone === "error" ? "error" : "info", title: r.headline, text: r.detail, buttons: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] });
  }
  const [first, ...rest] = attention;
  if (first) {
    const main = first.actions.find((a) => a.primary === true) ?? first.actions[0];
    // A failed gateway replaces the opening: cause in the headline and text, recovery as the buttons.
    const failed = first.id === "gateway" && first.health === "blocked";
    // "Activate here" already says the workspace is not active here: no badge or state dot repeats it.
    const activation = main?.action === "workspace.activate";
    blocks.push({
      t: "card", tone: first.tone, icon: activation ? "folder" : first.icon,
      title: failed ? r.headline : first.title,
      ...(first.detail ? { text: first.detail } : {}),
      ...(activation ? {} : { status: badge(first) }),
      ...(main ? { button: main } : {}),
      ...(first.actions.length > 1 ? { buttons: first.actions.filter((a) => a !== main).map((a) => ({ ...a, primary: false })) } : {}),
    });
  }
  const stale = staleClientRows(st.snapshot);
  if (rest.length || stale.length) {
    blocks.push(
      { t: "heading", text: t("presentation.overview.also_needs_you"), level: 2 },
      { t: "rows", label: t("presentation.overview.also_needs_you"), items: [...rest.map(attentionRow), ...stale] },
    );
  }

  blocks.push(
    { t: "heading", text: t("presentation.selectors.in_progress"), level: 2, link: { label: t("presentation.overview.all_operations"), icon: "arrow-right", route: "operations" } },
    { t: "rows", label: t("presentation.selectors.in_progress"), items: inProgress(st) },
    { t: "heading", text: t("presentation.overview.workspace_access"), level: 2 },
    { t: "rows", label: t("presentation.overview.workspace_access"), items: accessRows(st) },
    { t: "heading", text: t("presentation.overview.environment"), level: 2 },
    { t: "rows", label: t("presentation.overview.environment"), items: environmentRows(st) },
  );

  const folders = st.snapshot.folders ?? [];
  if (folders.length > 1) {
    blocks.push(
      { t: "heading", text: t("presentation.overview.workspace_folders"), level: 2 },
      { t: "rows", label: t("presentation.overview.workspace_folders"), items: folders.map((name, index): Row => ({ id: `root.${index}`, icon: "folder", title: plain(name, 80), text: t("presentation.overview.root_index", { index }) })) },
    );
  }

  const others = st.snapshot.coordination.windows.filter((x) => x.windowId !== st.snapshot.coordination.youId);
  if (others.length) {
    blocks.push(
      { t: "heading", text: t("presentation.overview.other_windows"), level: 2 },
      {
        t: "rows", label: t("presentation.overview.other_windows"), items: others.map((o): Row => ({
          id: `window.${o.windowId}`, icon: "window", title: plain(o.label, 40),
          text: `${plain(o.environment, 30)}${o.hostConnected ? "" : ` · ${t("presentation.pages.workspace_host_disconnected")}`}`,
          status: o.isHolder ? { label: t("common.active"), tone: "ok", icon: "pass" } : { label: t("presentation.pages.not_active"), tone: "neutral", icon: "circle-outline" },
        })),
      },
    );
  }
  return blocks;
}

function attentionRow(a: Summary): Row {
  // Only the leading card carries the one primary; the rest are quiet.
  const main = a.actions[0] === undefined ? undefined : { ...a.actions[0], primary: false };
  return { id: a.id, icon: a.icon, title: a.title, ...(a.detail ? { text: a.detail } : {}), status: badge(a), ...(main ? { button: main } : {}) };
}

/** Running operations, then subagent runs that have not ended. Unknown outcomes are attention, not progress. */
function inProgress(st: UiState): Row[] {
  const ops = operationsView(st);
  const running = ops.state === "ready" ? ops.rows.filter((o) => !o.terminal && !o.unknown && o.kind !== "subagent") : [];
  const items: Row[] = [
    ...running.map((o): Row => ({
      id: `op.${o.id}`, icon: "pulse", title: o.title, text: [o.kindLabel, o.caller, o.duration].filter((x) => x !== "").join(" · "),
      status: { label: o.stateLabel, tone: o.tone, icon: o.icon }, go: { label: t("common.details"), route: "operations" },
    })),
    // A run is listed once: with its own title, not as the operation it also is.
    ...(st.subagentRuns?.runs ?? []).filter((r) => isActive(r.state)).map((r) => runRow(st, r)),
  ].slice(0, MAX_IN_PROGRESS);
  if (ops.state !== "ready" || running.length === 0) {
    const s = operationsStatus(st);
    items.push({ id: "operations", icon: "pulse", title: t("common.operations"), status: { label: s.status, tone: s.tone, icon: s.icon }, go: { label: t("common.details"), route: "operations" } });
  }
  return items;
}

function accessRows(st: UiState): Row[] {
  const pv = policyView(st);
  const rows: Row[] = [{
    id: "permissions", icon: pv.state === "ready" && pv.fullControl ? "warning" : "shield", title: pv.state === "ready" ? modeWords(pv) : t("common.permissions"),
    text: pv.state === "ready" ? pv.meaning : modeWords(pv),
    aside: t("common.permissions"), go: { label: t("common.permissions"), route: "permissions" },
  }];
  // Local is always listed; remote channels only while they are in use or failing: with one on, "this machine only" is not the whole story.
  for (const c of channelFacts(st)) {
    const local = c.id === "local";
    if (!local && (c.state === "off" || c.state === "unconfigured" || c.state === "unavailable")) continue;
    const text = local ? (c.state === "active" ? t("presentation.overview.only_clients_on_this_machine") : (c.detail ?? c.status)) : c.detail;
    rows.push({ id: c.summaryId, icon: local ? "link" : "cloud", title: c.name, ...(text ? { text } : {}), status: { label: c.status, tone: c.tone, icon: c.icon }, go: c.open });
  }
  return rows;
}

function environmentRows(st: UiState): Row[] {
  const names = { bun: "Bun", python: "Python" } as const;
  const runtimes = st.runtimes?.runtimes ?? [];
  const ready = runtimes.filter((x) => x.state === "ready");
  const allReady = runtimes.length > 0 && ready.length === runtimes.length;
  const runtimeText = [
    ...(ready.length ? [t("presentation.overview.available", { list: ready.map((x) => `${names[x.runtime]}${x.version ? ` ${plain(x.version, 24)}` : ""}`).join(", ") })] : []),
    ...runtimes.filter((x) => x.state !== "ready" && x.reason !== undefined).map((x) => `${names[x.runtime]}: ${plainFull(redactReport(x.reason!)).slice(0, 160)}`),
  ].join(" · ");
  const browser = browserSummary(st);
  const sessions = st.browserHub?.sessions.length;
  const browserText = [browser.title, sessions === undefined ? undefined : sessions === 0 ? t("presentation.overview.no_active_sessions") : t("presentation.overview.active_sessions", { count: sessions }), browser.detail].filter((x): x is string => x !== undefined && x !== "");
  return [
    {
      id: "runtimes", icon: "terminal", title: t("presentation.overview.runtimes"),
      text: runtimeText || runtimesStatus(st),
      ...(runtimes.length === 0 ? {} : { status: allReady ? { label: t("common.ready"), tone: "ok" as const, icon: "pass" } : { label: runtimesStatus(st), tone: "warn" as const, icon: "warning" } }),
      go: { label: t("common.details"), route: "runtimes" },
    },
    {
      id: "browser", icon: "browser", title: t("common.browser"), text: browserText.join(" · "),
      status: badge(browser),
      go: { label: t("common.details"), route: "browser" },
    },
  ];
}
