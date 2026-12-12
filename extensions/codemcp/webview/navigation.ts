// The narrow Webview uses a single selector instead of wrapping every route into many rows.
import type { NavItem, Shell } from "../src/ui/presentation/blocks.js";
import { h } from "./dom.js";
import { tr } from "./i18n.js";

export function compactNavigation(shell: Shell, route: string, navigate: (item: NavItem) => void): HTMLElement {
  const select = h("select", { class: "nav-picker", "aria-label": tr("Control Center sections"), "data-key": "nav-picker" },
    ...shell.nav.map((g) => h("optgroup", { label: g.label }, ...g.items.map((n) => h("option", { value: n.route }, n.label)))));
  select.value = route.startsWith("tools.") ? "tools.activity" : route;
  select.addEventListener("change", () => {
    const found = shell.nav.flatMap((g) => g.items).find((n) => n.route === select.value);
    if (found) navigate(found);
  });
  return h("div", { class: "mobile-nav" }, select);
}