// Small helpers the page builders share.
import { type UiState } from "../models.js";
import { t } from "../../i18n.js";
import { type Badge, type Item, type Tone } from "./blocks.js";
import { operationsView, type Summary } from "./selectors.js";

export const badge = (s: { status: string; tone: Tone; icon: string }): Badge => ({ label: s.status, tone: s.tone, icon: s.icon });
export const MAX_ROWS = 100;

/** The first `max` items, plus the one the reader has selected when it lies beyond them: its details need its row. */
export function capped<T>(items: T[], max: number, selected: (item: T) => boolean): T[] {
  if (items.length <= max) return items;
  const shown = items.slice(0, max);
  const rest = items.slice(max).find(selected);
  if (rest !== undefined) shown.push(rest);
  return shown;
}

export function itemOf(s: Summary, extra: Partial<Item> = {}): Item {
  return { id: s.id, title: s.title, status: badge(s), ...(s.detail ? { text: s.detail } : {}), ...(s.actions.length ? { actions: s.actions } : {}), ...extra };
}

/** "3 running" / "Nothing running", the same words wherever operations are summarised. */
export function operationsStatus(st: UiState): { status: string; tone: Tone; icon: string } {
  const o = operationsView(st);
  if (o.state === "unavailable") return { status: t("common.unavailable"), tone: "neutral", icon: "warning" };
  if (o.state === "loading") return { status: t("common.checking"), tone: "neutral", icon: "sync" };
  if (o.unknown > 0) return { status: t("presentation.pages.unknown_outcomes", { count: o.unknown }), tone: "error", icon: "question" };
  return o.running > 0 ? { status: t("common.running_running", { running: o.running }), tone: o.blocking > 0 ? "warn" : "neutral", icon: "sync" } : { status: t("presentation.pages.nothing_running"), tone: "neutral", icon: "circle-outline" };
}

/** One line for the Runtimes & Assets card: only what the workspace host reported. */
export function runtimesStatus(st: UiState): string {
  const f = st.runtimes;
  if (!f) return t("presentation.pages.open_it_to_check");
  const ready = f.runtimes.filter((r) => r.state === "ready").length;
  return t("presentation.pages.of_runtimes_ready", { ready, count: f.runtimes.length });
}
