// The Settings page: every editable CodeMCP setting in one searchable place, grouped by what it affects. The forms are the
// same ones the feature pages use (their field ids and storage live in forms/registry.ts); a key that is no longer used is
// listed read-only with the reason, never as a control.
import { t } from "../../i18n.js";
import type { Snapshot } from "../status.js";
import type { Block, Forms } from "./blocks.js";
import { mcpModeBlocks } from "./mcp-mode-blocks.js";

type Group = Extract<Block, { t: "settingsGroups" }>["groups"][number];

export const SETTINGS_FORMS = ["settings.general", "settings.mcp", "settings.runtimes", "settings.terminal", "settings.logs", "settings.connections", "settings.legacy"] as const;

/** `permissionMode` is the mode in words, for the row that leads to the workspace permissions. */
export function settingsBlocks(query: string, forms: Forms, snapshot: Snapshot, permissionMode?: string): Block[] {
  const head: Block[] = [
    { t: "search", label: t("presentation.settings_page.search_all_settings"), value: query },
  ];
  // The heading of the mode facts repeats the category's own title.
  const mode = query === "" ? mcpModeBlocks(snapshot).filter((b, i) => !(i === 0 && b.t === "heading")) : [];
  const groups: Group[] = [];
  for (const id of SETTINGS_FORMS) {
    const found = forms.get(id);
    const form = found && found.fields.length > 0 ? found : undefined;
    const extra: Block[] = id === "settings.mcp" ? mode : id === "settings.general" && form && query === "" ? related(permissionMode) : [];
    if (!form && extra.length === 0) continue;
    const title = id === "settings.terminal" ? t("presentation.settings_page.execution") : id === "settings.mcp" ? t("presentation.mcp_mode.mcp_tool_mode") : form!.title;
    groups.push({ id, title, forms: form ? [form] : [], ...(extra.length > 0 ? { blocks: extra } : {}) });
  }
  const blocks: Block[] = [{ t: "settingsGroups", query, head, groups }];
  if (groups.length === 0) blocks.push({ t: "banner", tone: "neutral", icon: "search", title: t("presentation.settings_page.no_setting_matches"), text: t("presentation.settings_page.try_fewer_or_different_words") });
  blocks.push({ t: "buttons", label: t("presentation.settings_page.more"), items: [{ label: t("presentation.settings_page.open_in_editor_settings"), icon: "gear", action: "settings.open", link: true }] });
  return blocks;
}

function related(permissionMode: string | undefined): Block[] {
  const label = t("presentation.settings_page.workspace_permissions");
  return [
    { t: "heading", level: 2, text: t("presentation.settings_page.related_settings") },
    { t: "rows", label: t("presentation.settings_page.related_settings"), items: [{ id: "related.permissions", icon: "shield", title: label, ...(permissionMode !== undefined ? { text: permissionMode } : {}), go: { label, route: "permissions" } }] },
  ];
}
