// Small page actions for the dr3 flows: keyboard activation, focus, finding a control by its words, Escape, assertions.
import { click, evaluate, key, sleep, webviewRect } from "./harness.mjs";
import { inPage, press } from "./nav.mjs";
import { tryForm, withForm } from "./dr5-kit.mjs";

export const assert = (ok, message) => { if (!ok) throw new Error(message); };
export const q = JSON.stringify;

export const enter = (ed) => key(ed, "Enter", { code: "Enter", vk: 13, text: "\r" });
export const escape = async (ed) => { await key(ed, "Escape", { code: "Escape", vk: 27 }); await sleep(450); };
export const tab = (ed, shift = false) => key(ed, "Tab", { code: "Tab", vk: 9, shift });
export const arrow = (ed, dir) => key(ed, `Arrow${dir}`, { code: `Arrow${dir}`, vk: { Left: 37, Up: 38, Right: 39, Down: 40 }[dir] });
export const typeInto = (ed, text) => ed.cdp.send("Input.insertText", { text });

/** Focuses an element of the page and waits a beat; false when it is not there. */
export async function focus(ed, selector) {
  const ok = await inPage(ed, `(() => { const e = document.querySelector(${q(selector)}); if (!e) return false; e.scrollIntoView({ block: 'center' }); e.focus(); return document.activeElement === e; })()`);
  await sleep(150);
  return ok;
}

/** The data-key (or label) of the focused element, for "focus returned to the trigger" checks. */
export const focused = (ed) => inPage(ed, `(() => { const e = document.activeElement; return e ? (e.getAttribute('data-key') || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 40)) : ''; })()`);

/** Marks the first enabled element matching `css` whose text matches `re` with data-qa="hit"; returns its selector or null. */
export async function byText(ed, css, re) {
  const found = await inPage(ed, `(() => { document.querySelectorAll('[data-qa="hit"]').forEach((e) => e.removeAttribute('data-qa')); const re = new RegExp(${q(re.source)}, ${q(re.flags)}); const e = [...document.querySelectorAll(${q(css)})].find((x) => x.getBoundingClientRect().width > 0 && !x.disabled && x.getAttribute('aria-disabled') !== 'true' && re.test((x.getAttribute('aria-label') || x.textContent).trim())); if (!e) return false; e.setAttribute('data-qa', 'hit'); return true; })()`);
  return found ? '[data-qa="hit"]' : null;
}

export async function pressText(ed, css, re, options) {
  const sel = await byText(ed, css, re);
  return sel ? press(ed, sel, options) : false;
}

export const exists = (ed, selector) => inPage(ed, `!!document.querySelector(${q(selector)})`);
export const textOf = (ed, selector) => inPage(ed, `document.querySelector(${q(selector)})?.innerText ?? ''`);
export const mainClass = (ed) => inPage(ed, `document.querySelector('main')?.className ?? ''`);

// ---- the form editor tab -------------------------------------------------------------------------------------------------------

/** Waits until `selector` is on screen in the form editor tab. */
export async function waitForm(ed, selector = ".cm-editor form", ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tryForm(ed, (p) => p.eval(`!!document.querySelector(${q(selector)})`))) return true;
    await sleep(250);
  }
  throw new Error(`no ${selector} in a form editor`);
}
export const inForm = (ed, expr) => withForm(ed, (p) => p.eval(expr));

/** A real pointer click in the form editor tab, which also gives its frame the keyboard. False when the element is absent. */
export async function pressForm(ed, selector, { wait = 900 } = {}) {
  const r = await inForm(ed, `(() => { const e = document.querySelector(${q(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.x + Math.min(b.width / 2, 40), y: b.y + b.height / 2 }; })()`);
  if (!r) return false;
  // A notification in the corner covers the buttons at the end of the form: close it first, like a person would.
  await evaluate(ed, `document.querySelectorAll('.notification-toast .codicon-notifications-clear').forEach((e) => e.click())`);
  await sleep(300);
  const frame = await webviewRect(ed);
  await click(ed, frame.x + r.x, frame.y + r.y);
  await sleep(wait);
  return true;
}

/** Discards the edited draft like a person: the button, then the confirmation it asks for; the editor tab closes with it. */
export async function discardDraft(ed, ms = 10000) {
  assert(await pressForm(ed, '[data-key="editor:discard"]'), "no Discard");
  await waitForm(ed, '[role="alertdialog"] button, [role="dialog"] button');
  await inForm(ed, `(() => { const b = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].at(-1); setTimeout(() => b.click(), 30); return true; })()`);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tryForm(ed, async () => true) === undefined) return;
    await sleep(250);
  }
  throw new Error("the discarded tab is still open");
}

/** The open page dialog's words, or '' when none. */
export const pageDialog = (ed) => inPage(ed, `[...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].find((e) => e.getBoundingClientRect().width > 0 && !e.classList.contains('cc-activity'))?.innerText ?? ''`);

export async function waitPage(ed, expr, ms = 10000, what = expr) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await inPage(ed, expr).catch(() => undefined);
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const workbench = (ed, expr) => evaluate(ed, expr);
