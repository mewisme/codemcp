// The Control Center page: a renderer. It draws the blocks the extension host sends (text only, never markup), reports clicks
// as one of four message kinds, and keeps focus and scroll steady across refreshes. It holds no secrets and no state of its own
// beyond which sections are folded open.
import type { Block, Cell, HostMessage, Item, NavItem, Page, Shell, Tone, WebviewMessage } from "../ui/presentation/blocks.js";
import type { Button } from "../ui/presentation/actions.js";
import { h, icon } from "./dom.js";
import { settingsLayout } from "./settings-layout.js";
import { compactNavigation } from "./navigation.js";
import { t } from "./i18n.js";
import { applyResult, configureForms, hasUnsavedEdits, purgeSecrets, renderForm, restoreDrafts, snapshotDrafts } from "./forms.js";

declare function acquireVsCodeApi(): { postMessage(m: WebviewMessage): void; getState(): unknown; setState(s: unknown): void };
const api = acquireVsCodeApi();

const TONES: readonly string[] = ["ok", "warn", "error", "neutral"];
const tone = (item: Tone | undefined): string => (item !== undefined && TONES.includes(item) ? item : "neutral");
const send = (m: WebviewMessage): void => api.postMessage(m);

let current: { shell: Shell; page: Page } | undefined;
let composing = false;
let deferredDraw = false;
let lastRoute: string | undefined;
let lastFormSet: string | undefined;
const folded = new Set<string>();
let moveFocus = false;
let focusDetail = false;
let lastClick = 0;

function press(b: Button): void {
  const now = Date.now();
  if (now - lastClick < 350) return;
  lastClick = now;
  if (b.disabledReason !== undefined) return;
  if (b.action !== undefined) { focusDetail = b.action === "ui.agent.select" || b.action === "ui.managed.select" || b.action === "ui.trace.select"; moveFocus = focusDetail; send(b.target !== undefined ? { type: "action", action: b.action, target: b.target } : { type: "action", action: b.action }); }
  else if (b.route !== undefined) { moveFocus = true; send({ type: "navigate", route: b.route }); }
}
const keyOf = (b: Button): string => `${b.action ?? "go"}:${b.route ?? ""}:${b.target ?? ""}:${b.label}`;

let reasonSeq = 0;

function button(b: Button): HTMLElement {
  const reason = b.disabledReason;
  const id = reason !== undefined ? `reason-${++reasonSeq}` : undefined;
  const el = h("button", { type: "button", title: b.label, class: `btn${b.primary === true ? " primary" : ""}${b.danger === true ? " danger" : ""}${reason !== undefined ? " disabled" : ""}`, "data-key": keyOf(b), "aria-disabled": reason !== undefined ? "true" : undefined, "aria-describedby": id }, icon(b.icon), h("span", {}, b.label));
  el.addEventListener("click", () => press(b));
  // The reason is real text next to the button, so it is read and seen without hovering; a disabled button never disappears.
  return reason !== undefined ? h("span", { class: "btn-wrap" }, el, h("span", { class: "reason", id }, reason)) : el;
}

function status(s: { label: string; tone: Tone; icon: string }): HTMLElement {
  return h("span", { class: `badge ${tone(s.tone)}` }, icon(s.icon), h("span", {}, s.label));
}

function item(i: Item): HTMLElement {
  const title = i.select !== undefined
    ? (() => { const b = h("button", { type: "button", class: "link", title: i.title, "data-key": keyOf(i.select), "aria-current": i.selected === true ? "true" : undefined }, i.title); b.addEventListener("click", () => press(i.select as Button)); return b; })()
    : h("span", { class: "title" }, i.title);
  const main = h("div", { class: "main" }, h("div", { class: "head" }, title, i.status ? status(i.status) : undefined));
  if (i.subtitle) main.append(h("div", { class: "sub" }, i.subtitle));
  if (i.text) main.append(h("p", { class: "text" }, i.text));
  if (i.meta?.length) main.append(h("ul", { class: "meta" }, ...i.meta.map((m) => h("li", {}, m))));
  const row = h("li", { class: `row${i.selected === true ? " selected" : ""}${i.actions?.length === 1 ? " single-action" : (i.actions?.length ?? 0) > 1 ? " multi-action" : ""}`, "data-id": i.id }, main);
  if (i.actions?.length) row.append(h("div", { class: "actions" }, ...i.actions.map(button)));
  return row;
}

function cellOf(c: Cell): HTMLElement {
  return h("span", { class: `cell ${tone(c.tone)}${c.strong === true ? " strong" : ""}` }, c.icon !== undefined ? icon(c.icon) : undefined, h("span", {}, c.text));
}

/** A data table: the row header is the first cell (a link when the row can be opened), the current column is marked in words and style, and a row's controls come last. */
function grid(b: Extract<Block, { t: "grid" }>): Node {
  if (b.rows.length === 0 && b.empty) return h("section", { class: "empty" }, h("div", { class: "title" }, b.empty.title), h("p", { class: "text" }, b.empty.text));
  const withActions = b.rows.some((r) => (r.actions?.length ?? 0) > 0);
  const head = h("tr", {}, ...b.head.map((c, i) => h("th", { scope: "col", class: b.highlightCol === i ? "current" : undefined }, c)), withActions ? h("th", { scope: "col" }, t("web.legacy.control_center.actions")) : undefined);
  const rows = b.rows.map((r) => {
    const first = r.cells[0];
    const rowHeader = h("th", { scope: "row" }, r.select !== undefined
      ? (() => { const sel = r.select; const l = h("button", { type: "button", class: "link", title: first?.text ?? sel.label, "data-key": keyOf(sel), "aria-current": r.selected === true ? "true" : undefined }, first?.text ?? sel.label); l.addEventListener("click", () => press(sel)); return l; })()
      : first ? cellOf(first) : undefined);
    // A compact table becomes a stack of labelled lines when the page is narrow: each cell carries its column name.
    const cells = r.cells.slice(1).map((c, i) => h("td", { class: [b.highlightCol === i + 1 ? "current" : "", b.compact === true && c.text !== "" ? "labelled" : ""].filter((x) => x !== "").join(" ") || undefined, "data-label": b.compact === true && c.text !== "" ? b.head[i + 1] : undefined }, cellOf(c)));
    return h("tr", { class: r.selected === true ? "selected" : undefined, "data-id": r.id }, rowHeader, ...cells, withActions ? h("td", { class: "cell-actions" }, r.actions?.length ? h("div", { class: "table-row-actions" }, ...r.actions.map(button)) : undefined) : undefined);
  });
  return h("div", { class: ["table-wrap", b.compact === true ? "compact" : "", b.nowrap === true ? "nowrap" : ""].filter((x) => x !== "").join(" "), role: "region", tabindex: "0", "aria-label": b.label }, h("table", {}, h("caption", { class: "sr-only" }, b.label), h("thead", {}, head), h("tbody", {}, ...rows)));
}

/** Width the person gave the list of a master/detail page, kept across redraws (a redraw replaces the elements). */
let masterWidth: number | undefined;
const MASTER_MIN = 260;
const DETAIL_MIN = 280;

/** A list beside its details with a handle between them: drag it, or focus it and use the arrow keys. */
function splitView(b: Extract<Block, { t: "split" }>, render: (b: Block) => Node): Node {
  const master = h("div", { class: "master-pane" }, ...b.primary.map(render));
  const detail = h("div", { class: "detail-pane" }, ...b.detail.map(render));
  const handle = h("div", { class: "splitter", role: "separator", tabindex: "0", "aria-orientation": "vertical", "aria-label": t("web.legacy.control_center.resize_the_details_panel") });
  const section = h("section", { class: "master-detail", "aria-label": b.label }, master, handle, detail);
  const apply = (width: number): void => {
    const max = Math.max(MASTER_MIN, section.getBoundingClientRect().width - DETAIL_MIN);
    masterWidth = Math.round(Math.min(max, Math.max(MASTER_MIN, width)));
    section.style.setProperty("--master-w", `${masterWidth}px`);
  };
  if (masterWidth !== undefined) section.style.setProperty("--master-w", `${masterWidth}px`);
  handle.addEventListener("pointerdown", (e) => {
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => {
    if (handle.hasPointerCapture(e.pointerId)) apply(e.clientX - master.getBoundingClientRect().left);
  });
  const end = (e: PointerEvent): void => {
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    handle.classList.remove("dragging");
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 96 : 24;
    if (e.key === "ArrowLeft") apply(master.getBoundingClientRect().width - step);
    else if (e.key === "ArrowRight") apply(master.getBoundingClientRect().width + step);
    else return;
    e.preventDefault();
  });
  return section;
}

/** Real radio buttons in a fieldset: arrow keys move and select, Tab leaves the group. A choice is sent at once (it is not debounced like a button). */
function radios(b: Extract<Block, { t: "radios" }>): Node {
  const set = h("fieldset", { class: "radios" }, h("legend", {}, b.label));
  if (b.hint !== undefined) set.append(h("p", { class: "text small", id: "radios-hint" }, b.hint));
  for (const it of b.items) {
    const id = `radio-${it.id}`;
    const input = h("input", { type: "radio", name: "radios", id, value: it.id, "data-key": `radio:${it.id}`, "aria-describedby": `${id}-text` });
    input.checked = it.checked;
    input.addEventListener("change", () => { if (input.checked) send({ type: "action", action: b.action, target: it.id }); });
    set.append(h("div", { class: "radio" }, input, h("label", { for: id }, h("span", { class: "radio-label" }, it.label), h("span", { class: "radio-text", id: `${id}-text` }, it.text))));
  }
  return set;
}

/** A short non-secret value with a Copy button. The host decided what the text is; it is only ever drawn as text. */
function copyRow(b: Extract<Block, { t: "copy" }>): Node {
  const btn = h("button", { type: "button", class: "btn", "data-key": `copy:${b.label}` }, icon("copy"), h("span", {}, t("web.legacy.control_center.copy")));
  btn.addEventListener("click", () => {
    const done = (): void => notice("info", t("web.legacy.control_center.copied_label", { label: b.label }));
    const fallback = (): void => {
      const item = h("textarea", { "aria-hidden": "true", style: "position:fixed;opacity:0" });
      item.value = b.text;
      document.body.append(item);
      item.select();
      try { document.execCommand("copy"); done(); } catch { notice("error", t("web.legacy.control_center.could_not_copy_select_the_text")); }
      item.remove();
      btn.focus();
    };
    if (navigator.clipboard) navigator.clipboard.writeText(b.text).then(done, fallback); else fallback();
  });
  // A bearer value is drawn for the person to read or type, but a screen reader is not made to spell it out: Copy is the way.
  const text = h("code", { class: "copy-text", "aria-hidden": b.concealed === true ? "true" : undefined }, b.text);
  return h("div", { class: "copyrow" }, h("span", { class: "copy-label" }, b.label), h("div", { class: "copyrow-controls" }, text, btn));
}

/** The host verified this is a plain QR picture; it is shown as an image (never inserted as markup). */
function qr(b: Extract<Block, { t: "qr" }>): Node {
  const src = `data:image/svg+xml;base64,${btoa(b.svg)}`;
  return h("figure", { class: "qr" }, h("img", { class: "qr-img", src, alt: b.label, width: "224", height: "224" }));
}

/** Counted down by one timer for the whole page from an absolute time, so a redraw never restarts it. */
const countdownText = (until: number): string => {
  const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return s === 0 ? t("web.legacy.control_center.expired") : s >= 60 ? t("web.common.value_min_min_s", { value: Math.floor(s / 60), min: String(s % 60).padStart(2, "0") }) : t("web.common.value_s", { value: s });
};
function countdown(b: Extract<Block, { t: "countdown" }>): Node {
  return h("p", { class: "text countdown-row" }, h("span", { class: "copy-label" }, b.label), " ", h("strong", { class: "countdown", "data-expires": String(Math.trunc(b.expiresAtMs)), role: "timer" }, countdownText(b.expiresAtMs)));
}
setInterval(() => {
  for (const el of document.querySelectorAll<HTMLElement>(".countdown[data-expires]")) {
    const text = countdownText(Number(el.dataset["expires"] ?? "0"));
    if (el.textContent !== text) el.textContent = text;
  }
}, 1000);

function render(b: Block): Node {
  switch (b.t) {
    case "heading": return h(b.level === 2 ? "h2" : "h3", {}, b.text);
    case "text": return h("p", { class: `text${b.small === true ? " small" : ""} ${tone(b.tone)}` }, b.text);
    case "banner": {
      const body = h("div", { class: "body" }, h("div", { class: "title" }, b.title), b.text ? h("p", { class: "text" }, b.text) : undefined);
      if (b.actions?.length) body.append(h("div", { class: "actions" }, ...b.actions.map(button)));
      return h("section", { class: `banner ${tone(b.tone)}` }, icon(b.icon), body);
    }
    case "metrics": return h("div", { class: "metrics", role: "group", "aria-label": b.label }, ...b.items.map((m) => h("div", { class: `metric ${tone(m.tone)}` }, h("span", { class: "metric-label" }, m.icon ? icon(m.icon) : undefined, m.label), h("strong", { class: "metric-value" }, m.value))));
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
      return h("ul", { class: b.layout === "tiles" ? "list tile-list" : "list", "aria-label": b.label }, ...b.items.map(item));
    }
    case "split": return splitView(b, render);
    case "settingsGroups": return h("div", {}, ...b.head.map(render), settingsLayout(b, requestDraw));
    case "facts": return h("dl", { class: "facts" }, ...b.items.flatMap((f) => [h("dt", {}, f.k), h("dd", {}, f.v)]));
    case "buttons": return h("div", { class: `buttons${b.layout === "equal" ? " equal-actions" : " fluid-actions"}${b.layout === "related" ? " related-actions" : ""}${b.layout === undefined && b.items.length === 1 && b.items[0]?.primary !== true ? " compact-actions" : ""}`, role: "group", "aria-label": b.label }, ...b.items.map(button));
    case "disclosure": {
      const d = h("details", b.open === true && !folded.has(`closed:${b.summary}`) || folded.has(`open:${b.summary}`) ? { open: "" } : {}, h("summary", {}, b.summary), ...b.blocks.map(render));
      d.addEventListener("toggle", () => { folded.delete(`open:${b.summary}`); folded.delete(`closed:${b.summary}`); folded.add(`${d.open ? "open" : "closed"}:${b.summary}`); });
      return d;
    }
    case "filters":
      return h("div", { class: "filters", role: "group", "data-count": String(b.items.length), "aria-label": b.label }, ...b.items.map((f) => {
        const el = h("button", { type: "button", class: "chip", "aria-pressed": f.active ? "true" : "false", "data-key": `${f.action}:${f.target}` }, `${f.label}${f.count !== undefined ? ` (${f.count})` : ""}`);
        el.addEventListener("click", () => press({ label: f.label, action: f.action, target: f.target }));
        return el;
      }));
    case "pre": return h("pre", { class: "pre", tabindex: "0", role: "region", "aria-label": b.label }, b.text);
    case "steps": return h(b.bullets === true ? "ul" : "ol", { class: "steps", "aria-label": b.label }, ...b.items.map((s) => h("li", {}, s)));
    case "terms": return h("dl", { class: "terms" }, ...b.items.flatMap((item) => [h("dt", {}, item.term), h("dd", {}, item.text)]));
    case "table":
      return h("div", { class: "table-wrap" }, h("table", {}, h("caption", { class: "sr-only" }, b.label), h("thead", {}, h("tr", {}, ...b.head.map((c) => h("th", { scope: "col" }, c)))), h("tbody", {}, ...b.rows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, typeof c === "string" ? c : cellOf(c))))))));
    case "grid": return grid(b);
    case "form": return renderForm(b.form);
    case "copy": return copyRow(b);
    case "qr": return qr(b);
    case "countdown": return countdown(b);
    case "radios": return radios(b);
    case "search": {
      const input = h("input", { type: "search", id: "filter", class: "search", value: b.value, "data-key": "search", autocomplete: "off", spellcheck: "false" });
      let item: number | undefined;
      input.addEventListener("input", () => { if (item !== undefined) clearTimeout(item); item = setTimeout(() => send({ type: "filter", value: input.value.slice(0, 64) }), 250); });
      return h("div", { class: "searchbox" }, h("label", { for: "filter" }, b.label), input);
    }
    // Newer block kinds the old renderer has no picture for: the same facts as plain text.
    case "chart": return h("div", { class: "chart-text" }, h("p", { class: "text" }, b.summary), h("ul", { class: "meta", "aria-label": b.label }, ...b.items.map((i) => h("li", {}, `${i.label}: ${i.value}`))));
    case "timeline": return b.items.length === 0 && b.empty ? h("section", { class: "empty" }, h("div", { class: "title" }, b.empty.title), h("p", { class: "text" }, b.empty.text)) : h("ol", { class: "steps", "aria-label": b.label }, ...b.items.map((i) => h("li", {}, `${i.time} ${i.title}${i.status !== undefined ? ` (${i.status})` : ""}`)));
    case "tabs":
      return h("nav", { class: "tabs", "aria-label": b.label }, ...b.items.map((item) => {
        const el = h("button", { type: "button", class: "tab", "aria-current": item.active ? "page" : undefined, "data-key": `tab:${item.route}` }, item.label);
        el.addEventListener("click", () => press({ label: item.label, route: item.route }));
        return el;
      }));
  }
}

function navButton(n: NavItem): HTMLElement {
  const el = h("button", { type: "button", class: "nav-item", "aria-current": n.active ? "page" : undefined, "data-key": `nav:${n.route}` }, icon(n.icon), h("span", { class: "label" }, n.label),
    n.badge ? h("span", { class: "count", "aria-hidden": "true" }, String(n.badge)) : undefined,
    n.badge ? h("span", { class: "sr-only" }, `, ${n.badgeLabel ?? String(n.badge)}`) : undefined);
  el.addEventListener("click", () => press({ label: n.label, route: n.route }));
  return h("li", {}, el);
}

function draw(state: { shell: Shell; page: Page }): void {
  const root = document.getElementById("app");
  if (!root) return;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const key = active?.getAttribute("data-key") ?? undefined;
  const typing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  const caret = typing ? active.selectionStart : null;
  const caretEnd = typing ? active.selectionEnd : null;
  const scroller = document.scrollingElement;
  const top = scroller?.scrollTop ?? 0;
  const { shell, page } = state;
  const formSet = page.blocks.flatMap((b) => b.t === "form" ? [b.form.formId] : []).join("|");
  if (lastRoute !== undefined && (lastRoute !== page.route || formSet !== lastFormSet)) purgeSecrets();
  lastRoute = page.route;
  lastFormSet = formSet;
  const header = h("header", { class: "top" },
    h("p", { class: "brand" }, icon("plug"), "CodeMCP"),
    h("ul", { class: "chips", "aria-label": t("web.legacy.control_center.status") }, ...shell.chips.filter((c, i) => i < 2 || (i === 2 && c.tone === "warn")).map((c) => {
      const el = h("button", { type: "button", class: `chip-status ${tone(c.tone)}`, "data-key": `chip:${c.label}`, title: `${c.label}: ${c.status}` }, icon(c.icon), h("span", { class: "k" }, c.label), h("span", { class: "v" }, c.status));
      el.addEventListener("click", () => press({ label: c.label, route: c.route }));
      return h("li", {}, el);
    })));
  const nav = h("nav", { class: "nav", "aria-label": t("web.common.control_center_sections") },
    ...shell.nav.map((g, i) => h("div", { class: "nav-section" },
      h("p", { class: "nav-group", id: `nav-group-${i}` }, g.label),
      h("ul", { "aria-labelledby": `nav-group-${i}` }, ...g.items.map(navButton)))));
  const title = h("h1", { id: "page-title", tabindex: "-1" }, page.title);
  const main = h("main", { id: "main", class: `page page-${page.route.replace(/\./g, "-")}`, "aria-labelledby": "page-title" }, h("div", { class: "page-inner" }, title, ...page.blocks.map(render)));
  const compact = compactNavigation(shell, page.route, (n) => press({ label: n.label, route: n.route }));
  root.replaceChildren(header, compact, h("div", { class: "layout" }, nav, main));
  if (scroller) scroller.scrollTop = top;
  if (moveFocus) { moveFocus = false; const target = focusDetail ? document.querySelector<HTMLElement>(".detail-pane h3, .detail-pane h2") : title; focusDetail = false; (target ?? title).setAttribute("tabindex", "-1"); (target ?? title).focus({ preventScroll: false }); }
  else if (key !== undefined) {
    const again = [...document.querySelectorAll<HTMLElement>("[data-key]")].find((e) => e.getAttribute("data-key") === key);
    if (again) { again.focus({ preventScroll: true }); if ((again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement) && caret !== null && again.type !== "number" && again.type !== "checkbox") { try { again.setSelectionRange(caret, caretEnd ?? caret); } catch { /* a control without a selection */ } } }
  }
  persist();
}

let persistTimer: number | undefined;
/** The page's saved state: the section and the non-secret drafts. A typed secret is never part of it. */
function persist(): void {
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => { persistTimer = undefined; if (current) api.setState({ route: current.page.route, drafts: snapshotDrafts() }); }, 150);
}

/** Draws again unless an input method is composing text (a redraw would cut the composition). */
function requestDraw(): void {
  if (!current) return;
  if (composing) { deferredDraw = true; return; }
  draw(current);
}

window.addEventListener("compositionstart", () => { composing = true; }, true);
window.addEventListener("compositionend", () => { composing = false; if (deferredDraw) { deferredDraw = false; requestDraw(); } }, true);
window.addEventListener("pagehide", () => purgeSecrets());
window.addEventListener("beforeunload", () => { if (hasUnsavedEdits()) persist(); });

configureForms({ send, redraw: requestDraw, announce: (level, text) => notice(level, text), changed: persist });
restoreDrafts((() => { const saved: unknown = api.getState(); return typeof saved === "object" && saved !== null ? Reflect.get(saved, "drafts") : undefined; })());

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
    requestDraw();
  } else if (m.type === "notice") notice(m.level, m.text);
  else if (m.type === "form.result") applyResult(m);
});
send({ type: "ready" });
