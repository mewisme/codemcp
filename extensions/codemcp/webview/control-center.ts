// The Control Center page: a renderer. It draws the blocks the extension host sends (text only, never markup), reports clicks
// as one of four message kinds, and keeps focus and scroll steady across refreshes. It holds no secrets and no state of its own
// beyond which sections are folded open.
import type { Block, HostMessage, Item, Page, Shell, Tone, WebviewMessage } from "../src/ui/presentation/blocks.js";
import type { Button } from "../src/ui/presentation/actions.js";

declare function acquireVsCodeApi(): { postMessage(m: WebviewMessage): void; getState(): unknown; setState(s: unknown): void };
const api = acquireVsCodeApi();

const TONES: readonly string[] = ["ok", "warn", "error", "neutral"];
const tone = (t: Tone | undefined): string => (t !== undefined && TONES.includes(t) ? t : "neutral");
const ICON = /^[a-z0-9-]{1,40}$/;

type Attrs = Record<string, string | undefined>;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: (Node | string | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(k, v);
  for (const k of kids) if (k !== undefined) el.append(k);
  return el;
}
const icon = (name: string | undefined): HTMLElement => h("span", { class: `codicon codicon-${name !== undefined && ICON.test(name) ? name : "circle-small"}`, "aria-hidden": "true" });
const send = (m: WebviewMessage): void => api.postMessage(m);

let current: { shell: Shell; page: Page } | undefined;
const folded = new Set<string>();
let moveFocus = false;
let lastClick = 0;

function press(b: Button): void {
  const now = Date.now();
  if (now - lastClick < 350) return;
  lastClick = now;
  if (b.action !== undefined) { moveFocus = b.action === "ui.agent.select"; send(b.target !== undefined ? { type: "action", action: b.action, target: b.target } : { type: "action", action: b.action }); }
  else if (b.route !== undefined) { moveFocus = true; send({ type: "navigate", route: b.route }); }
}
const keyOf = (b: Button): string => `${b.action ?? "go"}:${b.route ?? ""}:${b.target ?? ""}:${b.label}`;

function button(b: Button): HTMLButtonElement {
  const el = h("button", { type: "button", class: `btn${b.primary === true ? " primary" : ""}${b.danger === true ? " danger" : ""}`, "data-key": keyOf(b) }, icon(b.icon), h("span", {}, b.label));
  el.addEventListener("click", () => press(b));
  return el;
}

function status(s: { label: string; tone: Tone; icon: string }): HTMLElement {
  return h("span", { class: `badge ${tone(s.tone)}` }, icon(s.icon), h("span", {}, s.label));
}

function item(i: Item): HTMLElement {
  const title = i.select !== undefined
    ? (() => { const b = h("button", { type: "button", class: "link", "data-key": keyOf(i.select), "aria-current": i.selected === true ? "true" : undefined }, i.title); b.addEventListener("click", () => press(i.select as Button)); return b; })()
    : h("span", { class: "title" }, i.title);
  const main = h("div", { class: "main" }, h("div", { class: "head" }, title, i.status ? status(i.status) : undefined));
  if (i.subtitle) main.append(h("div", { class: "sub" }, i.subtitle));
  if (i.text) main.append(h("p", { class: "text" }, i.text));
  if (i.meta?.length) main.append(h("ul", { class: "meta" }, ...i.meta.map((m) => h("li", {}, m))));
  const row = h("li", { class: `row${i.selected === true ? " selected" : ""}`, "data-id": i.id }, main);
  if (i.actions?.length) row.append(h("div", { class: "actions" }, ...i.actions.map(button)));
  return row;
}

function render(b: Block): Node {
  switch (b.t) {
    case "heading": return h(b.level === 2 ? "h2" : "h3", {}, b.text);
    case "text": return h("p", { class: `text${b.small === true ? " small" : ""} ${tone(b.tone)}` }, b.text);
    case "banner": {
      const body = h("div", { class: "body" }, h("div", { class: "title" }, b.title), b.text ? h("p", { class: "text" }, b.text) : undefined);
      if (b.actions?.length) body.append(h("div", { class: "actions" }, ...b.actions.map(button)));
      return h("section", { class: `banner ${tone(b.tone)}` }, icon(b.icon), body);
    }
    case "cards":
      return h("ul", { class: "cards", "aria-label": b.label }, ...b.items.map((c) => {
        const el = h("button", { type: "button", class: `card ${tone(c.tone)}`, "data-key": `card:${c.route}` }, h("span", { class: "card-head" }, icon(c.icon), h("span", { class: "card-title" }, c.title)), h("span", { class: "card-status" }, c.status), c.text ? h("span", { class: "card-text" }, c.text) : undefined);
        el.addEventListener("click", () => press({ label: c.title, route: c.route }));
        return h("li", {}, el);
      }));
    case "list": {
      if (b.items.length === 0 && b.empty) {
        const e = h("section", { class: "empty" }, h("div", { class: "title" }, b.empty.title), h("p", { class: "text" }, b.empty.text));
        if (b.empty.actions?.length) e.append(h("div", { class: "actions" }, ...b.empty.actions.map(button)));
        return e;
      }
      return h("ul", { class: "list", "aria-label": b.label }, ...b.items.map(item));
    }
    case "facts": return h("dl", { class: "facts" }, ...b.items.flatMap((f) => [h("dt", {}, f.k), h("dd", {}, f.v)]));
    case "buttons": return h("div", { class: "buttons", role: "group", "aria-label": b.label }, ...b.items.map(button));
    case "disclosure": {
      const d = h("details", b.open === true && !folded.has(`closed:${b.summary}`) || folded.has(`open:${b.summary}`) ? { open: "" } : {}, h("summary", {}, b.summary), ...b.blocks.map(render));
      d.addEventListener("toggle", () => { folded.delete(`open:${b.summary}`); folded.delete(`closed:${b.summary}`); folded.add(`${d.open ? "open" : "closed"}:${b.summary}`); });
      return d;
    }
    case "filters":
      return h("div", { class: "filters", role: "group", "aria-label": b.label }, ...b.items.map((f) => {
        const el = h("button", { type: "button", class: "chip", "aria-pressed": f.active ? "true" : "false", "data-key": `${f.action}:${f.target}` }, `${f.label}${f.count !== undefined ? ` (${f.count})` : ""}`);
        el.addEventListener("click", () => press({ label: f.label, action: f.action, target: f.target }));
        return el;
      }));
    case "steps": return h("ol", { class: "steps", "aria-label": b.label }, ...b.items.map((s) => h("li", {}, s)));
    case "terms": return h("dl", { class: "terms" }, ...b.items.flatMap((t) => [h("dt", {}, t.term), h("dd", {}, t.text)]));
    case "table":
      return h("div", { class: "table-wrap" }, h("table", {}, h("caption", { class: "sr-only" }, b.label), h("thead", {}, h("tr", {}, ...b.head.map((c) => h("th", { scope: "col" }, c)))), h("tbody", {}, ...b.rows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, c)))))));
    case "search": {
      const input = h("input", { type: "search", id: "filter", class: "search", value: b.value, "data-key": "search", autocomplete: "off", spellcheck: "false" });
      let t: number | undefined;
      input.addEventListener("input", () => { if (t !== undefined) clearTimeout(t); t = setTimeout(() => send({ type: "filter", value: input.value.slice(0, 64) }), 250); });
      return h("div", { class: "searchbox" }, h("label", { for: "filter" }, b.label), input);
    }
    case "tabs":
      return h("nav", { class: "tabs", "aria-label": b.label }, ...b.items.map((t) => {
        const el = h("button", { type: "button", class: "tab", "aria-current": t.active ? "page" : undefined, "data-key": `tab:${t.route}` }, t.label);
        el.addEventListener("click", () => press({ label: t.label, route: t.route }));
        return el;
      }));
  }
}

function navButton(n: { route: Button["route"]; label: string; icon: string; active: boolean; badge?: number }): HTMLElement {
  const el = h("button", { type: "button", class: "nav-item", "aria-current": n.active ? "page" : undefined, "data-key": `nav:${n.route ?? ""}` }, icon(n.icon), h("span", { class: "label" }, n.label), n.badge ? h("span", { class: "count", "aria-label": `${n.badge} need you` }, String(n.badge)) : undefined);
  el.addEventListener("click", () => press({ label: n.label, ...(n.route ? { route: n.route } : {}) }));
  return h("li", {}, el);
}

function draw(state: { shell: Shell; page: Page }): void {
  const root = document.getElementById("app");
  if (!root) return;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const key = active?.getAttribute("data-key") ?? undefined;
  const caret = active instanceof HTMLInputElement ? active.selectionStart : null;
  const scroller = document.scrollingElement;
  const top = scroller?.scrollTop ?? 0;
  const { shell, page } = state;
  const header = h("header", { class: "top" },
    h("p", { class: "brand" }, icon("plug"), "CodeMCP"),
    h("ul", { class: "chips", "aria-label": "Status" }, ...shell.chips.map((c) => {
      const el = h("button", { type: "button", class: `chip-status ${tone(c.tone)}`, "data-key": `chip:${c.label}`, title: `${c.label}: ${c.status}` }, icon(c.icon), h("span", { class: "k" }, c.label), h("span", { class: "v" }, c.status));
      el.addEventListener("click", () => press({ label: c.label, route: c.route }));
      return h("li", {}, el);
    })));
  const nav = h("nav", { class: "nav", "aria-label": "Control Center sections" },
    h("ul", {}, ...shell.nav.map(navButton)),
    h("p", { class: "nav-group", id: "more-label" }, "Tools & Data"),
    h("ul", { "aria-labelledby": "more-label" }, ...shell.more.map(navButton)));
  const title = h("h1", { id: "page-title", tabindex: "-1" }, page.title);
  const main = h("main", { id: "main", "aria-labelledby": "page-title" }, title, ...page.blocks.map(render));
  root.replaceChildren(header, h("div", { class: "layout" }, nav, main));
  if (scroller) scroller.scrollTop = top;
  if (moveFocus) { moveFocus = false; title.focus({ preventScroll: false }); }
  else if (key !== undefined) {
    const again = [...document.querySelectorAll<HTMLElement>("[data-key]")].find((e) => e.getAttribute("data-key") === key);
    if (again) { again.focus({ preventScroll: true }); if (again instanceof HTMLInputElement && caret !== null) again.setSelectionRange(caret, caret); }
  }
  api.setState({ route: page.route });
}

function notice(level: "info" | "error", text: string): void {
  const live = document.getElementById("live");
  if (!live) return;
  live.className = `live ${level}`;
  live.textContent = text;
  setTimeout(() => { if (live.textContent === text) { live.textContent = ""; live.className = "live"; } }, 9000);
}

let lastSeq = 0;
window.addEventListener("message", (ev: MessageEvent<unknown>) => {
  const m = ev.data as HostMessage | undefined;
  if (!m || typeof m !== "object") return;
  if (m.type === "state") {
    if (m.seq <= lastSeq) return;
    lastSeq = m.seq;
    current = { shell: m.shell, page: m.page };
    draw(current);
  } else if (m.type === "notice") notice(m.level, m.text);
});
send({ type: "ready" });
