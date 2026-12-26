// The surfaces DR3 touches and how each is reached on the Control Center page.
import { goto, press, section, sectionTabs } from "./nav.mjs";

export const SURFACES = [
  { surface: "overview", route: "overview" },
  { surface: "operations", route: "operations" },
  { surface: "diagnostics", route: "diagnostics" },
  { surface: "settings", route: "settings" },
  { surface: "connections", route: "connections" },
  { surface: "runtimes", route: "runtimes" },
  { surface: "permissions", route: "permissions", select: true },
  { surface: "plans", route: "plans", select: true },
  { surface: "agents", route: "agents", select: true },
  { surface: "activity", route: "tools.activity" },
  { surface: "backends", route: "backends", tabs: true },
  { surface: "authentication", route: "authentication", tabs: true },
];

/**
 * Shows `s` (and calls `visit(state)` once per section when it has `tabs`). Split pages open their first row first, so the
 * inline or side-by-side details are on screen. The page must be wide enough to have menus and tabs: size it before calling.
 */
export async function visitSurface(ed, s, visit) {
  await goto(ed, s.route);
  if (s.select) await press(ed, "main .cc-row-hit");
  if (!s.tabs) return visit("populated");
  const tabs = await sectionTabs(ed);
  if (!tabs.length) return visit("populated");
  for (const key of tabs) {
    const tab = key.split(":").pop();
    await section(ed, tab);
    await visit(tab);
  }
  await section(ed, tabs[0].split(":").pop());
}
