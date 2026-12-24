// What changed in the last update and what is left to do, plus the clients that still hold an outdated tool list.
import type { Localized, ReleaseAction } from "../../releases.js";
import { currentLanguage, t } from "../../i18n.js";
import type { Snapshot } from "../status.js";
import { actionRef } from "../whats-new.js";
import type { Button, Route } from "./actions.js";
import type { Block, Item } from "./blocks.js";
import { plain } from "./copy.js";

const say = (text: Localized): string => text[currentLanguage()];

/** Warnings for clients that have not fetched the current tool list; empty when none. */
export function staleClientBlocks(s: Snapshot): Block[] {
  return (s.mcp?.actual?.clients ?? []).map((c): Block => ({
    t: "banner", tone: "warn", icon: "debug-restart",
    title: t("presentation.whats_new.refresh_tools_of", { client: plain(c.label, 60) }),
    text: t("presentation.whats_new.refresh_then_enable_new_actions"),
    actions: [{ label: t("presentation.whats_new.done"), icon: "check", action: "mcp.clientDismiss", target: c.principal }],
  }));
}

function buttonsOf(version: string, action: ReleaseAction): Button[] {
  const target = actionRef(version, action);
  const open: Button[] = action.type === "openRoute" ? [{ label: t("presentation.whats_new.open"), icon: "arrow-right", route: action.params.route as Route }]
    : action.type === "note" ? []
    : [{ label: t("presentation.whats_new.open"), icon: action.type === "openDoc" ? "link-external" : "settings-gear", action: "release.run", target }];
  return [...open, { label: t("presentation.whats_new.done"), icon: "check", action: "release.done", target }];
}

export function whatsNewBlocks(s: Snapshot): Block[] {
  const blocks: Block[] = staleClientBlocks(s);
  const view = s.whatsNew;
  if (!view || view.releases.length === 0) return [...blocks, { t: "text", text: t("presentation.whats_new.no_notes_for_this_version") }];
  const openai = s.openai?.enabled === true;
  const cloudflare = s.cloudflare !== undefined && (s.cloudflare.namedEnabled || s.cloudflare.quick.configured);
  const connections = { "openai-tunnel": openai, cloudflare, "local-http": s.localHttp?.enabled === true };
  for (const release of view.releases) {
    blocks.push({ t: "heading", text: t("presentation.whats_new.version", { version: release.version }), level: 2 });
    blocks.push({ t: "steps", label: t("presentation.whats_new.version", { version: release.version }), bullets: true, items: release.highlights.map(say) });
    const actions = release.actions.filter((a) => !a.when || a.when.connection.some((c) => connections[c]));
    if (actions.length === 0) continue;
    blocks.push({ t: "heading", text: t("presentation.whats_new.to_do"), level: 3 });
    blocks.push({ t: "list", label: t("presentation.whats_new.to_do"), actionLayout: "card", items: actions.map((a): Item => {
      const ref = actionRef(release.version, a);
      const done = view.done.includes(ref);
      return { id: `release.${ref}`, title: say(a.title), ...(done ? { status: { label: t("presentation.whats_new.marked_done"), tone: "ok", icon: "pass-filled" } } : { actions: buttonsOf(release.version, a) }) };
    }) });
  }
  return blocks;
}
