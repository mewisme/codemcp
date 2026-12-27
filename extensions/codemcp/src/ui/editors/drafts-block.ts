// The drafts of this window, listed below the tab of the page each editor belongs to, and all of them in one paged list on
// request. Rows exist only while something is not yet applied, and say enough to tell two of the same kind apart.
import { t } from "../../i18n.js";
import { plain } from "../presentation/copy.js";
import type { Block } from "../presentation/blocks.js";
import type { DraftSummary } from "./service.js";

export const DRAFTS_PER_PAGE = 15;

const draftTitle = (d: DraftSummary): string => {
  const name = d.name === undefined ? "" : plain(d.name, 48);
  return name === "" ? d.title : `${d.title}: ${name}`;
};

/**
 * What a draft is called among `peers`. Technical ids are added only for a draft whose title another one shares: where
 * it writes, then a short code when that is the same too.
 */
export function draftName(d: DraftSummary, peers: readonly DraftSummary[]): { title: string; ids: string[] } {
  const title = draftTitle(d);
  const twins = peers.filter((p) => p.id !== d.id && draftTitle(p) === title);
  if (twins.length === 0) return { title, ids: [] };
  const target = plain(d.target ?? "", 48);
  const code = twins.some((p) => plain(p.target ?? "", 48) === target) ? `#${d.id.slice(0, 4)}` : "";
  return { title, ids: [target, code].filter((x) => x !== "") };
}

/** One draft in a list or chooser: what it is, and below it whatever ids it needs and its state. */
export function draftLabel(d: DraftSummary, now: number, peers: readonly DraftSummary[]): { title: string; detail: string } {
  const { title, ids } = draftName(d, peers);
  const state = d.expiresAt === undefined ? t("editor.drafts.open") : t("editor.drafts.closed", { count: Math.max(1, Math.ceil((d.expiresAt - now) / 60_000)) });
  return { title, detail: [...ids, state].join(" · ") };
}

const rows = (drafts: readonly DraftSummary[], all: readonly DraftSummary[], now: number): Block => ({
  t: "rows",
  label: t("editor.drafts.heading"),
  items: drafts.map((d) => {
    const label = draftLabel(d, now, all);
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
    return [{ t: "heading", level: 2, text: t("editor.drafts.heading"), ...more }, ...(here.length > 0 ? [rows(here, all, now)] : [])];
  }
  const pages = Math.ceil(all.length / DRAFTS_PER_PAGE);
  const at = Math.min(Math.max(0, page), pages - 1);
  return [
    { t: "heading", level: 2, text: t("editor.drafts.all_heading"), link: nav(t("editor.drafts.here"), "here") },
    rows(all.slice(at * DRAFTS_PER_PAGE, (at + 1) * DRAFTS_PER_PAGE), all, now),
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
