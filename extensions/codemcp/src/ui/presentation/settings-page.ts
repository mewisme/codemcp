// The Settings page: every editable CodeMCP setting in one searchable place, grouped by what it affects. The forms are the
// same ones the feature pages use (their field ids and storage live in forms/registry.ts); a key that is no longer used is
// listed read-only with the reason, never as a control.
import { t } from "../../i18n.js";
import type { Snapshot } from "../status.js";
import type { Block, Forms } from "./blocks.js";
import { mcpModeBlocks } from "./mcp-mode-blocks.js";

export const SETTINGS_FORMS = ["settings.general", "settings.mcp", "settings.runtimes", "settings.terminal", "settings.logs", "settings.connections", "settings.legacy"] as const;

export function settingsBlocks(query: string, forms: Forms, snapshot: Snapshot): Block[] {
  const head: Block[] = [
    { t: "search", label: t("presentation.settings_page.search_settings"), value: query },
  ];
  const blocks: Block[] = query === "" ? mcpModeBlocks(snapshot) : [];
  const groups: { id: string; title: string; forms: NonNullable<ReturnType<Forms["get"]>>[] }[] = [];
  for (const id of SETTINGS_FORMS) {
    const form = forms.get(id);
    if (!form || form.fields.length === 0) continue;
    groups.push({ id, title: id === "settings.terminal" ? t("presentation.settings_page.execution") : form.title, forms: [form] });
  }
  blocks.push({ t: "settingsGroups", query, head, groups });
  if (groups.length === 0) blocks.push({ t: "banner", tone: "neutral", icon: "search", title: t("presentation.settings_page.no_setting_matches"), text: t("presentation.settings_page.try_fewer_or_different_words") });
  blocks.push({ t: "buttons", label: t("presentation.settings_page.more"), items: [{ label: t("presentation.settings_page.open_in_editor_settings"), icon: "gear", action: "settings.open" }] });
  return blocks;
}
