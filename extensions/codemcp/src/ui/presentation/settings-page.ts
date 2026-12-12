// The Settings page: every editable CodeMCP setting in one searchable place, grouped by what it affects. The forms are the
// same ones the feature pages use (their field ids and storage live in forms/registry.ts); a key that is no longer used is
// listed read-only with the reason, never as a control.
import { tr } from "../../i18n.js";
import type { Block, Forms } from "./blocks.js";

export const SETTINGS_FORMS = ["settings.general", "settings.runtimes", "settings.terminal", "settings.logs", "settings.connections", "settings.browser", "settings.legacy"] as const;

export function settingsBlocks(query: string, forms: Forms): Block[] {
  const blocks: Block[] = [
    { t: "search", label: tr("Search settings"), value: query },
    { t: "text", small: true, text: tr("Settings are stored at user level, so they follow you across workspaces. Each one shows its default and where its current value comes from. Tunnel tokens and API keys are on the Connections page; they are kept in secret storage and cannot be edited here.") },
  ];
  const groups: { id: string; title: string; forms: NonNullable<ReturnType<Forms["get"]>>[] }[] = [];
  for (const id of SETTINGS_FORMS) {
    const form = forms.get(id);
    if (!form || form.fields.length === 0) continue;
    groups.push({ id, title: id === "settings.terminal" ? tr("Execution") : form.title, forms: [form] });
  }
  blocks.push({ t: "settingsGroups", query, groups });
  if (groups.length === 0) blocks.push({ t: "banner", tone: "neutral", icon: "search", title: tr("No setting matches"), text: tr("Try fewer or different words.") });
  blocks.push({ t: "buttons", label: tr("More"), items: [{ label: tr("Open in editor settings"), icon: "gear", action: "settings.open" }] });
  return blocks;
}
