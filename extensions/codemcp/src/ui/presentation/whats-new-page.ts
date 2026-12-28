// What changed in the last update and what is left to do, plus the clients that still hold an outdated tool list.
import type { Localized, ReleaseAction } from "../../releases.js";
import { currentLanguage, t } from "../../i18n.js";
import type { Snapshot } from "../status.js";
import { actionRef, actionWire } from "../whats-new.js";
import type { Button, Route } from "./actions.js";
import type { Block, PageHead, Row } from "./blocks.js";
import { plain } from "./copy.js";
import { clientWire } from "./wire-ids.js";

const say = (text: Localized): string => text[currentLanguage()];

/** Says only what the gateway saw: a client that did not ask for the list may still have refreshed it some other way. */
function staleText(s: Snapshot, principal: string): string {
  const seen = s.mcp?.actual?.contacts.find((c) => c.principal === principal);
  const at = Math.max(seen?.discoverMs ?? 0, seen?.initializeMs ?? 0);
  return at > (seen?.listMs ?? 0)
    ? t("presentation.whats_new.connected_without_asking", { time: new Date(at).toLocaleTimeString(currentLanguage()) })
    : t("presentation.whats_new.refresh_then_enable_new_actions");
}

/** Warnings for clients that have not fetched the current tool list; empty when none. */
export function staleClientBlocks(s: Snapshot): Block[] {
  return (s.mcp?.actual?.clients ?? []).map((c): Block => ({
    t: "banner", tone: "warn", icon: "debug-restart",
    title: t("presentation.whats_new.refresh_tools_of", { client: plain(c.label, 60) }),
    text: staleText(s, c.principal),
    actions: [{ label: t("presentation.whats_new.done"), icon: "check", action: "mcp.clientDismiss", target: clientWire(c.principal) }],
  }));
}

/** The same reminders as rows, for the pages that list what is left to do. */
export function staleClientRows(s: Snapshot): Row[] {
  return (s.mcp?.actual?.clients ?? []).map((c): Row => ({
    id: `client.${c.principal}`, icon: "link",
    title: t("presentation.whats_new.refresh_tools_of", { client: plain(c.label, 60) }),
    text: staleText(s, c.principal),
    button: { label: t("presentation.whats_new.mark_done"), icon: "check", action: "mcp.clientDismiss", target: clientWire(c.principal) },
  }));
}

/** An ordinary first word; an identifier such as `rootId` or a setting name keeps its casing. */
const PLAIN_WORD = /^\p{Ll}+(?=[\s,;]|$)/u;

/** A highlight is one sentence or two: the first clause titles the row and the rest describes it. */
function split(text: string): { title: string; text?: string } {
  const m = /(?::|\.) /.exec(text);
  if (!m) return { title: text };
  const rest = text.slice(m.index + 2);
  return { title: text.slice(0, m.index), text: PLAIN_WORD.test(rest) ? rest.charAt(0).toUpperCase() + rest.slice(1) : rest };
}

function openButton(version: string, action: ReleaseAction): Button | undefined {
  if (action.type === "note") return undefined;
  const label = t("presentation.whats_new.open");
  return action.type === "openRoute" ? { label, route: action.params.route as Route } : { label, action: "release.run", target: actionWire(version, action) };
}

const ACTION_ICON: Record<ReleaseAction["type"], string> = { openSetting: "settings-gear", openRoute: "arrow-right", openDoc: "book", note: "info" };

function actionRow(version: string, a: ReleaseAction, done: boolean, saving: boolean, failed: boolean): Row {
  const go = openButton(version, a);
  const base: Row = { id: `release.${actionRef(version, a)}`, icon: ACTION_ICON[a.type], title: say(a.title), ...(go ? { go } : {}) };
  if (saving) return { ...base, status: { label: t("presentation.whats_new.saving"), tone: "neutral", icon: "sync~spin" } };
  const action = done ? "release.undo" : "release.done";
  const target = actionWire(version, a);
  if (failed) return { ...base, status: { label: t("presentation.whats_new.not_saved"), tone: "error", icon: "error" }, button: { label: t("presentation.whats_new.retry"), icon: "refresh", action, target } };
  return done
    ? { ...base, status: { label: t("presentation.whats_new.marked_done"), tone: "ok", icon: "pass-filled" }, button: { label: t("presentation.whats_new.undo"), icon: "discard", action, target } }
    : { ...base, button: { label: t("presentation.whats_new.mark_done"), icon: "check", action, target } };
}

export function whatsNewHead(s: Snapshot): PageHead | undefined {
  const version = s.whatsNew?.releases[0]?.version;
  return version === undefined ? undefined : { note: t("presentation.whats_new.version", { version }) };
}

export function whatsNewBlocks(s: Snapshot): Block[] {
  const view = s.whatsNew;
  const stale = staleClientRows(s);
  const counted = (title: string, rows: Row[]): Block[] => rows.length === 0 ? [] : [
    { t: "heading", text: `${title} · ${rows.length}`, level: 2 },
    { t: "rows", label: title, items: rows },
  ];
  const needed = (rows: Row[]): Block[] => counted(t("presentation.whats_new.action_needed"), rows);
  const latest = view?.releases[0];
  if (!view || !latest) return [...needed(stale), { t: "text", text: t("presentation.whats_new.no_notes_for_this_version") }];

  const openai = s.openai?.enabled === true;
  const cloudflare = s.cloudflare !== undefined && (s.cloudflare.namedEnabled || s.cloudflare.quick.configured);
  const connections = { "openai-tunnel": openai, cloudflare, "local-http": s.localHttp?.enabled === true };
  const applies = (a: ReleaseAction): boolean => !a.when || a.when.connection.some((c) => connections[c]);

  const lead = latest.highlights[0]!;
  // The one setting a release can change under the reader's feet: its action is offered beside the lead change.
  const mode = latest.actions.find((a) => a.type === "openSetting" && a.params.setting === "codemcp.mcp.mode" && applies(a));
  const leadParts = split(say(lead));
  const blocks: Block[] = [{
    t: "card", tone: "neutral", icon: "package", title: leadParts.title, ...(leadParts.text ? { text: leadParts.text } : {}),
    ...(mode ? { buttons: [{ label: t("presentation.whats_new.review_mode"), icon: "arrow-right", action: "release.run", target: actionWire(latest.version, mode) }] } : {}),
  }];

  const open: Row[] = [...stale];
  const finished: Row[] = [];
  for (const release of view.releases) {
    for (const a of release.actions) {
      if (!applies(a)) continue;
      const key = actionRef(release.version, a);
      const done = view.done.includes(key);
      (done ? finished : open).push(actionRow(release.version, a, done, view.pending.includes(key), view.failed.includes(key)));
    }
  }
  blocks.push(...needed(open), ...counted(t("presentation.whats_new.marked_done"), finished));

  const highlight = (text: string, id: string): Row => ({ id, icon: "sparkle", ...split(text) });
  const rows = latest.highlights.slice(1).map((h, i) => highlight(say(h), `highlight.${latest.version}.${i + 1}`));
  if (rows.length) {
    blocks.push(
      { t: "heading", text: t("presentation.whats_new.highlights"), level: 2 },
      { t: "rows", label: t("presentation.whats_new.highlights"), items: rows.slice(0, 3) },
    );
  }
  const more: Block[] = [];
  if (rows.length > 3) more.push({ t: "rows", label: t("presentation.whats_new.highlights"), items: rows.slice(3) });
  for (const release of view.releases.slice(1)) {
    const title = t("presentation.whats_new.version", { version: release.version });
    more.push({ t: "heading", text: title, level: 2 }, { t: "rows", label: title, items: release.highlights.map((h, i) => highlight(say(h), `highlight.${release.version}.${i}`)) });
  }
  if (more.length) blocks.push({ t: "disclosure", summary: t("presentation.whats_new.more_changes"), blocks: more });
  return blocks;
}
