// The drafts of this window, listed on the page each editor belongs to. Rows exist only while something is not yet applied.
import { t } from "../../i18n.js";
import type { Block } from "../presentation/blocks.js";
import type { DraftSummary } from "./service.js";

export function draftBlocks(drafts: readonly DraftSummary[], now: number): Block[] {
  if (drafts.length === 0) return [];
  return [
    { t: "heading", level: 2, text: t("editor.drafts.heading") },
    {
      t: "rows",
      label: t("editor.drafts.heading"),
      items: drafts.map((d) => ({
        id: `draft:${d.id}`,
        title: d.title,
        text: d.expiresAt === undefined ? t("editor.drafts.open") : t("editor.drafts.closed", { count: Math.max(1, Math.ceil((d.expiresAt - now) / 60_000)) }),
        buttons: [
          { label: t("editor.drafts.discard"), action: "ui.editor.discard" as const, target: d.id },
          { label: t("editor.drafts.resume"), action: "ui.editor.resume" as const, target: d.id },
        ],
      })),
    },
  ];
}
