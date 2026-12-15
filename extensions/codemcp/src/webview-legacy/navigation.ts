// The narrow Webview uses a single selector instead of wrapping every route into many rows.
import type { NavItem, Shell } from "../ui/presentation/blocks.js";
import { h } from "./dom.js";
import { t } from "./i18n.js";

export function compactNavigation(shell: Shell, route: string, navigate: (item: NavItem) => void): HTMLElement {
  const select = h("select", { class: "nav-picker", "aria-label": t("web.common.control_center_sections"), "data-key": "nav-picker" },
    ...shell.nav.map((g) => h("optgroup", { label: g.label }, ...g.items.map((n) => h("option", { value: n.route }, n.label)))));
  select.value = route.startsWith("tools.") ? "tools.activity" : route;
  select.addEventListener("change", () => {
    const found = shell.nav.flatMap((g) => g.items).find((n) => n.route === select.value);
    if (found) navigate(found);
  });
  return h("div", { class: "mobile-nav" }, select);
}