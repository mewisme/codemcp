// The drafts of this window, listed below the tab of the page each editor belongs to, and all of them in one paged list on
// request. Rows exist only while something is not yet applied, and say enough to tell two of the same kind apart.
import { t } from "../../i18n.js";
import { plain } from "../presentation/copy.js";
import type { Block } from "../presentation/blocks.js";
import type { DraftSummary } from "./service.js";

export const DRAFTS_PER_PAGE = 15;

/** The words that tell one draft from another: what it is (and its own name), and where it writes, a short code, its state. */
export function draftLabel(d: DraftSummary, now: number): { title: string; detail: string } {
  const name = d.name === undefined ? "" : plain(d.name, 48);
  const state = d.expiresAt === undefined ? t("editor.drafts.open") : t("editor.drafts.closed", { count: Math.max(1, Math.ceil((d.expiresAt - now) / 60_000)) });
  const target = d.target === undefined ? "" : plain(d.target, 48);
  return {
    title: name === "" ? d.title : `${d.title}: ${name}`,
    detail: [target, `#${d.id.slice(0, 4)}`, state].filter((x) => x !== "").join(" · "),
  };
}

const rows = (drafts: readonly DraftSummary[], now: number): Block => ({
  t: "rows",
  label: t("editor.drafts.heading"),
  items: drafts.map((d) => {
    const label = draftLabel(d, now);
    return {
      id: `draft:${d.id}`,
      title: label.title,
      text: label.detail,
      buttons: [
        { label: t("editor.drafts.discard"), action: "ui.editor.discard" as const, target: d.id },
        { label: t("editor.drafts.resume"), action: "ui.editor.resume" as const, target: d.id },
      ],
    };
  }),
});

/**
 * `here` are the drafts of the tab on screen, `all` every draft of the window. `page` is set while the window-wide list is
 * open (0-based), which then replaces the tab's own list.
 */
export function draftBlocks(here: readonly DraftSummary[], all: readonly DraftSummary[], now: number, page?: number): Block[] {
  if (all.length === 0) return [];
  const nav = (label: string, target: string) => ({ label, action: "ui.editor.drafts" as const, target });
  if (page === undefined) {
    const more = all.length > here.length ? { link: nav(t("editor.drafts.all", { count: all.length }), "0") } : {};
    return [{ t: "heading", level: 2, text: t("editor.drafts.heading"), ...more }, ...(here.length > 0 ? [rows(here, now)] : [])];
  }
  const pages = Math.ceil(all.length / DRAFTS_PER_PAGE);
  const at = Math.min(Math.max(0, page), pages - 1);
  return [
    { t: "heading", level: 2, text: t("editor.drafts.all_heading"), link: nav(t("editor.drafts.here"), "here") },
    rows(all.slice(at * DRAFTS_PER_PAGE, (at + 1) * DRAFTS_PER_PAGE), now),
    ...(pages > 1 ? [
      { t: "text", small: true, text: t("editor.drafts.page", { page: at + 1, pages }) } as const,
      { t: "buttons", label: t("editor.drafts.all_heading"), items: [
        ...(at > 0 ? [nav(t("editor.drafts.previous"), String(at - 1))] : []),
        ...(at < pages - 1 ? [nav(t("editor.drafts.next"), String(at + 1))] : []),
      ] } as const satisfies Block,
    ] : []),
  ];
}

/** Puts the drafts right below the page's tab strip (the tabs stay where they are), or at the top of a page without tabs. */
export function placeDrafts(blocks: Block[], drafts: readonly Block[]): void {
  if (drafts.length === 0) return;
  let at = blocks.length;
  while (at > 0) {
    const b = blocks[at - 1]!;
    if (b.t === "tabs" || (b.t === "filters" && b.tabs === true)) break;
    at--;
  }
  blocks.splice(at, 0, ...drafts);
}
