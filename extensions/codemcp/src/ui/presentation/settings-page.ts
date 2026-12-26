// The Settings page: every editable CodeMCP setting in one searchable place, grouped by what it affects. The forms are the
// same ones the feature pages use (their field ids and storage live in forms/registry.ts); a key that is no longer used is
// listed read-only with the reason, never as a control.
import { t } from "../../i18n.js";
import { FIELD_BY_ID, FORM_BY_ID, NAMED_FIELDS } from "../forms/registry.js";
import type { Snapshot } from "../status.js";
import type { Block, Forms, Row } from "./blocks.js";
import { namedSummary } from "./connections-page.js";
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
    const extra: Block[] = id === "settings.mcp" ? mode : id === "settings.general" && form && query === "" ? related(permissionMode) : id === "settings.connections" ? named(query, forms, snapshot) : [];
    if (!form && extra.length === 0) continue;
    const title = id === "settings.terminal" ? t("presentation.settings_page.execution") : id === "settings.mcp" ? t("presentation.mcp_mode.mcp_tool_mode") : form?.title ?? FORM_BY_ID.get(id)!.title;
    groups.push({ id, title, forms: form ? [form] : [], ...(extra.length > 0 ? { blocks: extra } : {}) });
  }
  const blocks: Block[] = [{ t: "settingsGroups", query, head, groups }];
  if (groups.length === 0) blocks.push({ t: "banner", tone: "neutral", icon: "search", title: t("presentation.settings_page.no_setting_matches"), text: t("presentation.settings_page.try_fewer_or_different_words") });
  blocks.push({ t: "buttons", label: t("presentation.settings_page.more"), items: [{ label: t("presentation.settings_page.open_in_editor_settings"), icon: "gear", action: "settings.open", link: true }] });
  return blocks;
}

/** The Named Tunnel is edited in its own tab: a summary here, and under a search one row per field the words match. */
function named(query: string, forms: Forms, snapshot: Snapshot): Block[] {
  const form = forms.get("connection.named");
  if (!form) return [];
  const q = query.trim().toLowerCase();
  const rows: Row[] = [];
  if (q === "") {
    rows.push({ id: "named", icon: "globe", title: t("common.cloudflare_named_tunnel"), text: namedSummary(form), button: { label: t("presentation.connections_page.edit"), icon: "edit", action: "ui.named.edit" } });
  } else {
    for (const id of [...NAMED_FIELDS, "cloudflare.named.enabled"]) {
      const def = FIELD_BY_ID.get(id)!;
      if (!`${def.label} ${def.help} ${def.id}`.toLowerCase().includes(q)) continue;
      const on = snapshot.cloudflare?.namedEnabled ?? form.fields.find((f) => f.id === id)?.value === true;
      rows.push({
        id, icon: "globe", title: def.label, text: `${t("common.cloudflare_named_tunnel")} · ${namedSummary(form)}`,
        ...(id === "cloudflare.named.enabled"
          ? { toggle: { on, label: def.label, action: on ? "cloudflare.named.disable" as const : "cloudflare.named.enable" as const } }
          : { button: { label: t("presentation.connections_page.edit"), icon: "edit", action: "ui.named.edit" as const, target: id } }),
      });
    }
  }
  return rows.length > 0 ? [{ t: "rows", label: t("common.cloudflare_named_tunnel"), items: rows }] : [];
}

function related(permissionMode: string | undefined): Block[] {
  const label = t("presentation.settings_page.workspace_permissions");
  return [
    { t: "heading", level: 2, text: t("presentation.settings_page.related_settings") },
    { t: "rows", label: t("presentation.settings_page.related_settings"), items: [{ id: "related.permissions", icon: "shield", title: label, ...(permissionMode !== undefined ? { text: permissionMode } : {}), go: { label, route: "permissions" } }] },
  ];
}
