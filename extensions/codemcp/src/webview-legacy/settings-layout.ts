// Category navigation for host-resolved Webview settings. Host validation and saves remain unchanged.
import { h } from "./dom.js";
import { renderForm } from "./forms.js";
import { t } from "./i18n.js";
import type { Block } from "../ui/presentation/blocks.js";
type Groups = Extract<Block, { t: "settingsGroups" }>;
let selected = "settings.general";
export function settingsLayout(b: Groups, redraw: () => void): HTMLElement {
  const nav = h("nav", { class: "settings-nav", "aria-label": t("web.legacy.settings_layout.settings") });
  const searching = b.query.trim() !== "";
  const active = b.groups.find((g) => g.id === selected) ?? b.groups[0];
  if (searching) nav.append(h("p", { class: "settings-search-context" }, t("web.legacy.settings_layout.search_settings")));
  for (const g of searching ? [] : b.groups) {
    const button = h("button", { type: "button", class: "settings-nav-item", "aria-current": !searching && active?.id === g.id ? "page" : undefined, "data-key": `settings:${g.id}` }, g.title);
    button.addEventListener("click", () => { selected = g.id; redraw(); });
    nav.append(button);
  }
  const visible = searching ? b.groups : active ? [active] : [];
  const content = h("div", { class: "settings-content" }, ...visible.map((g) => h("section", { class: "settings-group" }, ...g.forms.map(renderForm))));
  return h("div", { class: "settings-layout" }, nav, content);
}