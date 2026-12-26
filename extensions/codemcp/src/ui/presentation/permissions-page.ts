// The Permissions page. It reads the shared selector the sidebar reads (policyView), so the mode never differs between the two.
// Looking at a mode only changes what the page shows; applying it is the explicit button (the command confirms Full Control).
import { t } from "../../i18n.js";
import { type UiState } from "../models.js";
import { type Button } from "./actions.js";
import { type Block, type Cell, type PageHead, type Row } from "./blocks.js";
import { CATEGORIES, categoryWord, fullControlWarning, modeFallbacks, plain } from "./copy.js";
import { policyView, workspaceName } from "./selectors.js";

const diagnosticsButton = (): Button => ({ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" });

/** What the host's verdict means to the reader: `auto` runs without a prompt just as `allow` does. */
function verdict(value: string | undefined): Required<Pick<Cell, "text" | "icon" | "tone">> {
  switch (value) {
    case "allow": case "auto": return { text: t("common.allow"), icon: "pass", tone: "ok" };
    case "ask": return { text: t("presentation.permissions_page.ask_first"), icon: "clock", tone: "warn" };
    case "deny": return { text: t("presentation.permissions_page.denied"), icon: "circle-slash", tone: "error" };
    default: return { text: t("common.unknown_2"), icon: "question", tone: "neutral" };
  }
}

const ROW_ICON: Record<string, string> = { read: "file", write: "folder", execute: "terminal", network: "browser", control: "shield" };
function capabilityTitle(c: string): string {
  switch (c) {
    case "read": return t("presentation.permissions_page.read_and_search");
    case "write": return t("presentation.permissions_page.file_changes");
    case "execute": return t("presentation.permissions_page.commands_and_tests");
    case "network": return t("presentation.permissions_page.web_actions");
    case "control": return t("presentation.permissions_page.control_actions");
    default: return categoryWord(c);
  }
}

function modeSummary(id: string): string | undefined {
  switch (id) {
    case "read_only": return t("presentation.permissions_page.search_and_inspect_files");
    case "ask": return t("presentation.permissions_page.ask_before_changes");
    case "auto_execute": return t("presentation.permissions_page.run_commands_and_tests");
    case "trusted_workspace": return t("presentation.permissions_page.allow_edits_commands_and_tests");
    case "full_control": return t("presentation.permissions_page.no_approval_prompts");
    default: return undefined;
  }
}

/** The mode in force, beside the title: looking at another mode never changes it. */
export function permissionsHead(st: UiState): PageHead | undefined {
  const view = policyView(st);
  if (view.state !== "ready") return undefined;
  const mode = view.policy.mode;
  const found = view.policy.modes.find((m) => m.id === mode);
  const label = found ? plain(modeFallbacks()[mode]?.label ?? found.label, 40) : view.label;
  return { status: { label: t("presentation.permissions_page.in_use", { mode: label }), icon: "shield", tone: mode === "full_control" ? "warn" : "ok" } };
}

export function permissionsPage(st: UiState, preview?: string): Block[] {
  const view = policyView(st);
  if (view.state === "unavailable") {
    return [
      { t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages_core.the_permission_mode_is_unavailable"), text: view.reason, actions: [diagnosticsButton()] },
      { t: "heading", text: t("presentation.pages_core.the_presets"), level: 2 },
      { t: "steps", label: t("presentation.pages_core.permission_presets"), bullets: true, items: Object.values(modeFallbacks()).map((m) => `${m.label}: ${m.text}`) },
    ];
  }
  if (view.state === "loading") return [{ t: "banner", tone: "neutral", icon: "sync", title: t("presentation.pages_core.checking_the_permission_mode"), text: t("presentation.pages_core.waiting_for_the_gateway_the_mode") }];
  const p = view.policy;
  const labelOf = (m: { id: string; label: string }): string => plain(modeFallbacks()[m.id]?.label ?? m.label, 40);
  const textOf = (m: { id: string; description: string }): string => plain(modeFallbacks()[m.id]?.text ?? m.description, 200);
  const current = p.modes.find((m) => m.id === p.mode);
  const previewed = p.modes.find((m) => m.id === preview);
  const shown = previewed ?? current;
  const isCurrent = shown?.id === current?.id;
  const shownId = shown?.id ?? p.mode;
  const shownLabel = shown ? labelOf(shown) : view.label;

  const list: Row[] = p.modes.map((m) => ({
    id: `mode.${m.id}`, title: labelOf(m),
    text: modeSummary(m.id) ?? textOf(m),
    // The mode in force carries its own marker, so it never reads as the one merely being looked at.
    ...(m.id === p.mode ? { status: { label: t("presentation.permissions_page.current_mode"), icon: "pass", tone: "ok" as const } } : {}),
    selected: m.id === shownId,
    go: { label: labelOf(m), action: "ui.permissions.preview", target: m.id },
  }));

  const detail: Block[] = [
    { t: "heading", text: shownLabel, level: 3 },
    { t: "text", small: true, text: isCurrent ? t("presentation.permissions_page.current_policy_for_this_workspace") : t("presentation.permissions_page.preview_not_applied") },
    { t: "rows", label: shownLabel, items: CATEGORIES.map((c): Row => { const v = verdict(p.matrix[shownId]?.[c]); return { id: `cap.${c}`, icon: ROW_ICON[c]!, title: capabilityTitle(c), status: { label: v.text, icon: v.icon, tone: v.tone } }; }) },
  ];
  if (!isCurrent) detail.push({ t: "buttons", label: t("presentation.pages_core.permission_actions"), items: [{ label: t("presentation.permissions_page.switch_to", { label: shownLabel }), action: "permissions.setMode", target: shownId, primary: true }] });
  detail.push({ t: "heading", text: t("presentation.permissions_page.policy_details"), level: 2 }, { t: "text", text: shown ? textOf(shown) : view.meaning });
  if (shownId === "full_control") detail.push({ t: "text", tone: "warn", text: isCurrent ? fullControlWarning() : `${fullControlWarning()} ${t("presentation.pages_core.choosing_full_control_asks_you_to")}` });
  const reset: Button = { label: t("presentation.pages_core.reset_to_default_ask_for_approval"), icon: "discard", action: "permissions.reset" };
  if (view.isDefault) reset.disabledReason = t("presentation.pages_core.already_using_the_default_ask_for");
  detail.push({ t: "buttons", label: t("presentation.pages_core.permission_actions"), items: [reset] });

  const blocks: Block[] = [
    { t: "text", text: t("presentation.permissions_page.this_policy_applies_to", { workspace: workspaceName(st.snapshot) }) },
    {
      t: "split", label: t("common.permission_mode"),
      primary: [{ t: "heading", text: t("common.permission_mode"), level: 2 }, { t: "rows", label: t("common.permission_mode"), items: list }], detail,
      ...(previewed ? { detailKey: previewed.id } : {}),
    },
  ];
  return blocks;
}
