/* global fetch */
// The DR3 behaviours driven like a person in the real window. Each flow records named checks into the evidence and shoots the
// states a picture is needed for. Flows change only the disposable test window and never press anything that reaches outside it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, key, mcp, runCommand, setWebviewSize, sleep } from "./harness.mjs";
import { goto, inPage, press, section, sectionTabs } from "./nav.mjs";
import { capture, HEIGHT, MASK } from "./dr3-evidence.mjs";
import { filesHolding } from "./dr3-files.mjs";
import { FOCUS, POPUPS } from "./checks.mjs";
import { typeInto as typeForm } from "./dr5-kit.mjs";
import { arrow, assert, byText, discardDraft, enter, escape, exists, focus, focused, inForm, mainClass, pageDialog, pressForm, pressText, q, tab, textOf, typeInto, waitForm, waitPage, workbench } from "./dr3-kit.mjs";

/** Tabs through the shown page from its title: every stop visible, ringed once and not clipped, until the order repeats. */
export async function tabWalk(ed, evidence, meta, steps = 70) {
  await inPage(ed, `(() => { document.scrollingElement.scrollTop = 0; const h = document.querySelector('#page-title'); h?.setAttribute('tabindex', '-1'); h?.focus(); return 1; })()`);
  const seen = new Set();
  const problems = [];
  let stops = 0;
  for (let i = 0; i < steps; i++) {
    await key(ed, "Tab", { code: "Tab", vk: 9 });
    await sleep(120);
    const at = await inPage(ed, FOCUS);
    if (!at) break;
    if (seen.has(at.id)) break;
    seen.add(at.id);
    stops++;
    problems.push(...at.problems);
  }
  evidence.check("focus order", stops ? problems : ["Tab reached no control of the page"], meta);
}

/** Opens every menu and select of the page near the bottom of a short viewport: flipped or shifted, inside it, focus returned. */
export async function popups(ed, evidence, meta, width = meta.width) {
  await setWebviewSize(ed, width, 480);
  const count = await inPage(ed, `[...document.querySelectorAll('main [aria-haspopup="menu"], main [data-slot="select-trigger"], main [aria-haspopup="listbox"]')].filter((e) => e.getBoundingClientRect().width > 0 && !e.disabled && e.getAttribute('aria-disabled') !== 'true').map((e, i) => e.setAttribute('data-qa', 'pop' + i)).length`);
  for (let i = 0; i < Math.min(count, 6); i++) {
    const sel = `[data-qa="pop${i}"]`;
    if (!(await focus(ed, sel))) continue;
    await enter(ed);
    await sleep(500);
    const { found, problems } = await inPage(ed, POPUPS);
    if (!found.length) { evidence.skip(`popup ${meta.surface} #${i}`, "Enter opened nothing"); continue; }
    evidence.check("popup collision", problems, { ...meta, width, state: `${meta.state ?? "populated"} popup ${i}` });
    if (i === 0) await evidence.shot(ed, { ...meta, width, state: `${meta.state ?? "populated"}-menu` });
    await escape(ed);
    evidence.check("popup returns focus", (await inPage(ed, `document.activeElement === document.querySelector(${q(sel)})`)) ? [] : [`focus is on ${await focused(ed)}`], { ...meta, width, state: `popup ${i}` });
  }
  await setWebviewSize(ed, width, HEIGHT);
}

const step = async (ed, evidence, name, run) => {
  try { await run(); console.log("ok", name); }
  catch (e) { await evidence.failed(ed, name, e); }
  evidence.save();
};

export async function activityPopover(ed, evidence, meta) {
  await step(ed, evidence, "activity popover", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "operations");
    const page = await mainClass(ed);
    assert(await focus(ed, '[data-key="chip:gateway"]'), "no activity trigger");
    await enter(ed);
    await sleep(500);
    assert(await exists(ed, ".cc-activity"), "Enter did not open the activity panel");
    assert((await mainClass(ed)) === page, "opening the panel navigated");
    const rows = await inPage(ed, `[...document.querySelectorAll('[data-key^="activity:"]')].map((e) => e.getAttribute('data-key'))`);
    evidence.check("activity rows", ["gateway", "workspace", "mode", "local", "openai", "named", "quick", "auth", "running", "decisions"].filter((k) => !rows.includes(`activity:${k}`)).map((k) => `no ${k} row`), meta);
    evidence.check("popup collision", (await inPage(ed, POPUPS)).problems, { ...meta, width: 1440, state: "activity" });
    await evidence.shot(ed, { ...meta, surface: "activity-panel", state: "open", width: 1440 });
    await escape(ed);
    evidence.check("activity Escape", !(await exists(ed, ".cc-activity")) && (await focused(ed)) === (await inPage(ed, `document.querySelector('[data-key="chip:gateway"]').getAttribute('data-key')`)) ? [] : ["panel open or focus not on the trigger"], meta);
    await press(ed, '[data-key="chip:gateway"]');
    await press(ed, "#page-title");
    evidence.check("activity outside click", (await exists(ed, ".cc-activity")) ? ["still open after an outside click"] : [], meta);
    await press(ed, '[data-key="chip:gateway"]');
    await press(ed, '[data-key="activity-link:permissions"]');
    evidence.check("activity link", (await mainClass(ed)).includes("page-permissions") ? [] : [`link led to ${await mainClass(ed)}`], meta);
  });
}

export async function findPage(ed, evidence, meta) {
  await step(ed, evidence, "find page", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "overview");
    assert(await focus(ed, '[data-key="find:open"]'), "no Find page button");
    await enter(ed);
    await sleep(500);
    await typeInto(ed, meta.locale === "vi" ? "mô hình" : "model");
    await sleep(500);
    await evidence.shot(ed, { ...meta, surface: "find", state: "query", width: 1440 });
    const ring = await inPage(ed, FOCUS);
    evidence.check("find field focus", ring?.problems ?? ["nothing focused"], meta);
    await arrow(ed, "Down");
    await enter(ed);
    await sleep(900);
    evidence.check("find Enter opens", (await mainClass(ed)).includes("page-overview") ? ["still on the overview"] : [], meta);
    await focus(ed, '[data-key="find:open"]');
    await enter(ed);
    await sleep(400);
    await escape(ed);
    evidence.check("find Escape", !(await exists(ed, ".cc-find")) && (await focused(ed)) === "find:open" ? [] : [`focus on ${await focused(ed)}`], meta);
  });
}

/** A confirmation: Cancel focused first, Escape and an outside click approve nothing, focus returns to the opener. */
export async function confirmDialog(ed, evidence, meta) {
  await step(ed, evidence, "permission confirmation", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "permissions");
    assert(await pressText(ed, "main .cc-row-hit", /full|toàn quyền/i), "no Full Control row");
    const go = await byText(ed, "[data-detail] button", /switch to|chuyển sang/i);
    assert(go, "the details have no switch button");
    await focus(ed, go);
    await enter(ed);
    await waitPage(ed, `!!document.querySelector('[role="alertdialog"]')`, 8000, "a confirmation");
    await sleep(300);
    const first = await focused(ed);
    evidence.check("confirm focuses Cancel", /cancel|hủy/i.test(first) ? [] : [`focused ${first}`], meta);
    const words = await pageDialog(ed);
    evidence.check("confirm has one Cancel", (words.match(/^(cancel|hủy)$/gim)?.length ?? 0) === 1 ? [] : [words.slice(0, 200)], meta);
    evidence.check("popup collision", (await inPage(ed, POPUPS)).problems, { ...meta, width: 1440, state: "confirm" });
    await evidence.shot(ed, { ...meta, surface: "dialogs", state: "risk-confirm", width: 1440 });
    await press(ed, "#page-title", { wait: 400 });
    evidence.check("outside click approves nothing", (await exists(ed, '[data-detail]')) && /switch to|chuyển sang/i.test(await textOf(ed, "[data-detail]")) ? [] : ["the mode changed"], meta);
    if (await exists(ed, '[role="alertdialog"]')) await escape(ed);
    evidence.check("Escape cancels", (await exists(ed, '[role="alertdialog"]')) || !/switch to|chuyển sang/i.test(await textOf(ed, "[data-detail]")) ? ["dialog open or mode changed"] : [], meta);
  });
  // The disposable window only: elevate it to see the warning on the collapsed status, then restore the default.
  await step(ed, evidence, "elevated access stays visible", async () => {
    const go = await byText(ed, "[data-detail] button", /switch to|chuyển sang/i);
    assert(go, "the details have no switch button");
    await focus(ed, go);
    await enter(ed);
    await waitPage(ed, `!!document.querySelector('[role="alertdialog"]')`, 8000, "a confirmation");
    await tab(ed);
    await enter(ed);
    await waitPage(ed, `!!document.querySelector('[data-key="chip:gateway"] [data-elevated]')`, 10_000, "the elevated warning on the status");
    await evidence.shot(ed, { ...meta, surface: "activity-panel", state: "elevated", width: 1440 });
    // A press during the redraw that follows a policy change is lost.
    await sleep(1500);
    assert(await pressText(ed, "main .cc-row-hit", /ask for approval|hỏi/i), "no Ask for Approval row");
    assert(await pressText(ed, "[data-detail] button", /switch to|chuyển sang/i), "no switch back");
    if (await pageDialog(ed)) await escape(ed);
  });
  await step(ed, evidence, "workspace choice", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "overview");
    assert(await focus(ed, '[data-key="chip:workspace"]'), "no workspace button");
    await enter(ed);
    await waitPage(ed, `!!document.querySelector('[role="dialog"] [role="radio"], [role="alertdialog"] [role="radio"]')`, 8000, "a choice dialog");
    await evidence.shot(ed, { ...meta, surface: "dialogs", state: "choice", width: 1440 });
    const before = await inPage(ed, `[...document.querySelectorAll('[role="radio"]')].findIndex((e) => e.getAttribute('aria-checked') === 'true')`);
    await arrow(ed, "Down");
    await sleep(300);
    evidence.check("selecting a choice applies nothing", (await exists(ed, '[role="radio"]')) ? [] : ["the dialog closed on selection"], meta);
    await escape(ed);
    assert(await focus(ed, '[data-key="chip:workspace"]'), "no workspace button");
    await enter(ed);
    await sleep(600);
    const after = await inPage(ed, `[...document.querySelectorAll('[role="radio"]')].findIndex((e) => e.getAttribute('aria-checked') === 'true')`);
    evidence.check("Escape keeps the workspace", before === after ? [] : [`was ${before}, is ${after}`], meta);
    await escape(ed);
  });
}

/** Sign-in method switches: a change is a draft until Save, Cancel drops it, and Save asks before anything is applied. */
export async function authMethods(ed, evidence, meta) {
  await step(ed, evidence, "authentication methods", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "authentication");
    // The page remembers its last section: the sign-in methods are its first.
    await press(ed, `[data-key="${(await sectionTabs(ed))[0]}"]`);
    const shown = () => inPage(ed, `[...document.querySelectorAll('main [role="switch"]')].map((e) => e.id + ' ' + e.getAttribute('aria-checked')).join()`);
    const before = await shown();
    assert(/auth-require true/.test(before) && /auth-oauth/.test(before) && /auth-bearer/.test(before), `unexpected switches: ${before}`);
    const toggle = async () => { assert(await press(ed, "#auth-oauth"), "no OAuth switch"); return shown(); };
    evidence.check("a switch changes only the draft", (await toggle()) !== before && (await inPage(ed, `document.querySelector('[data-key="auth:save"]')?.disabled`)) === false ? [] : ["nothing to save after the press"], meta);
    assert(await press(ed, '[data-key="auth:cancel"]'), "no Cancel");
    evidence.check("cancel restores the switches", (await shown()) === before ? [] : [`was ${before}, is ${await shown()}`], meta);
    await toggle();
    assert(await press(ed, '[data-key="auth:save"]', { wait: 1500 }), "no Save");
    evidence.check("saving asks first", (await pageDialog(ed)) ? [] : ["no confirmation"], meta);
    await escape(ed);
    await sleep(700);
    await press(ed, '[data-key="auth:cancel"]');
    evidence.check("a declined confirmation applies nothing", (await shown()) === before ? [] : [`was ${before}, is ${await shown()}`], meta);
  });
}

const SECRET = /cmcp_[0-9a-f]{16}_[0-9a-f]{64}/;

/** The secret of the editor tab's one-time reveal dialog, read into memory, then masked on screen before anything is shot. */
async function takeSecret(ed) {
  const code = `document.querySelector('[role="dialog"] ul li code')`;
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const found = SECRET.exec(await inForm(ed, `${code}?.textContent ?? ''`).catch(() => ""))?.[0];
    if (found) {
      await inForm(ed, MASK);
      return found;
    }
    await sleep(250);
  }
  throw new Error("the one-time reveal dialog did not appear");
}

/** POSTs tools/list to the local MCP endpoint with `secret` as the bearer; the HTTP status only. */
async function callStatus(ed, secret) {
  const { url } = JSON.parse(readFileSync(join(ed.work, "state", "mcp-endpoint.json"), "utf8"));
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }) });
  return r.status;
}

/** The data-key of the `action` button on the card of the token named `name` (the card also shows the id's last four). */
const tokenRowKey = (ed, action, name) => inPage(ed, `(() => { for (const b of document.querySelectorAll('[data-key^="ui.tokens.${action}:"]')) { const last = '…' + /tkn_[0-9a-f]+/.exec(b.getAttribute('data-key'))[0].slice(-4); let n = b; while (n && !n.textContent.includes(last)) n = n.parentElement; if (n?.textContent.includes(${q(name)})) return b.getAttribute('data-key'); } return ''; })()`);

async function createToken(ed, name, extraScope) {
  assert(await press(ed, '[data-key^="ui.tokens.new"]'), "no Create token button");
  await waitForm(ed, "#bearer-name");
  await typeForm(ed, "#bearer-name", name);
  if (extraScope) await pressForm(ed, `#bearer-scope-${extraScope}`, { wait: 200 });
  assert(await pressForm(ed, '[data-key="editor:submit"]'), "no submit button");
  // A new token is always reviewed first; the reveal dialog comes after.
  await waitForm(ed, '[data-key="editor:confirm"]');
  assert(await pressForm(ed, '[data-key="editor:confirm"]'), "no confirm button");
  return takeSecret(ed);
}

export async function tokens(ed, evidence, meta) {
  await step(ed, evidence, "bearer tokens", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "authentication");
    assert(await section(ed, "tokens"), "no Bearer tokens tab");
    const secret = await createToken(ed, "CI review");
    await evidence.shot(ed, { ...meta, surface: "tokens", state: "one-time-secret-masked", width: 1440 });
    await escape(ed);
    await sleep(1500);
    evidence.check("secret gone after the reveal closes", SECRET.test(await inPage(ed, "document.body.innerHTML")) ? ["a token secret is still in the webview DOM"] : [], meta);
    evidence.check("token listed, masked", /CI review/.test(await textOf(ed, "main")) && /…[0-9a-f]{4}/.test(await textOf(ed, "main")) ? [] : ["the new token is not listed masked"], meta);
    evidence.check("secret not stored by the gateway", filesHolding(join(ed.work, "state"), secret).map((f) => `secret in ${f.slice(ed.work.length)}`), meta);
    const other = await createToken(ed, "Test runner", "write");
    await escape(ed);
    await sleep(1500);
    await capture(ed, evidence, { ...meta, surface: "tokens", state: "list" }, 640);
    await capture(ed, evidence, { ...meta, surface: "tokens", state: "list" }, 1440);
    evidence.check("a managed token is accepted locally", (await callStatus(ed, secret)) === 200 ? [] : ["refused"], meta);
    // Revoke waits in the row's "more" menu, beside the visible Edit.
    const edit = await tokenRowKey(ed, "edit", "CI review");
    assert(edit, "no Edit action on CI review");
    assert(await inPage(ed, `(() => { let n = document.querySelector('[data-key="${edit}"]'); while (n && !n.querySelector('[aria-haspopup="menu"]')) n = n.parentElement; const m = n?.querySelector('[aria-haspopup="menu"]'); m?.setAttribute('data-qa', 'more'); return !!m; })()`), "no row menu on CI review");
    await press(ed, '[data-qa="more"]');
    assert(await pressText(ed, '[role="menuitem"]', /revoke|thu hồi/i), "no Revoke in the row menu");
    assert(await pageDialog(ed), "revoke asked nothing");
    await evidence.shot(ed, { ...meta, surface: "tokens", state: "revoke-confirm", width: 1440 });
    assert(await pressText(ed, '[role="alertdialog"] button, [role="dialog"] button', /revoke|thu hồi/i), "no confirm button");
    await sleep(900);
    evidence.check("revocation is immediate", (await callStatus(ed, secret)) === 401 ? [] : ["the revoked token still works"], meta);
    evidence.check("other token unaffected", (await callStatus(ed, other)) === 200 ? [] : ["refused"], meta);
    const remove = await tokenRowKey(ed, "delete", "CI review");
    assert(remove, "no delete action on the revoked token");
    await press(ed, `[data-key="${remove}"]`);
    assert(await pressText(ed, '[role="alertdialog"] button, [role="dialog"] button', /delete|xóa/i), "no confirm button");
    await sleep(900);
    evidence.check("revoked record deleted", /CI review/.test(await textOf(ed, "main")) ? ["still listed"] : [], meta);
    evidence.check("csp and masking", (await inPage(ed, MASK)) === 0 ? [] : ["a secret-shaped string was on the page"], meta);
  });
}

const LONG = "long text here you must trim 100 chars first to display ".repeat(4).trim();
const PY = `a = 1\nprint('${LONG}' and 'short'.__mul__(100))\nnote = '${LONG}'\nprint(a, len(note), 'café ✓ Tiếng Việt')\nprint('x' * 20000)\n`;

/** Real `execute` calls, then their Code Mode detail in Activity: source view, folded literals, long output, editor documents. */
export async function codeMode(ed, evidence, meta) {
  await step(ed, evidence, "code mode call", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    const call = mcp(ed, "execute", { language: "py", code: PY, sessionId: "dr3-py" });
    await answerApproval(ed, "allowOnce", 45_000);
    const result = await Promise.race([call, sleep(90_000).then(() => undefined)]);
    assert(result, "execute did not finish");
    assert(!result.isError, `execute failed: ${JSON.stringify(result.structuredContent ?? {}).slice(0, 200)}`);
    await goto(ed, "tools.activity");
    assert(await pressText(ed, "main .cc-row-hit", /execute/), "the execute call is not in Activity");
    await waitPage(ed, `!!document.querySelector('[data-slot="code-source"]')`, 15_000, "the source view");
    const source = () => textOf(ed, '[data-slot="code-source"]');
    const folded = await source();
    evidence.check("long literal folded in the preview", folded.includes(LONG) ? ["the full literal is shown unfolded"] : [], meta);
    evidence.check("code around the fold kept", folded.includes("'short'.__mul__(100)") && folded.includes("café ✓ Tiếng Việt") ? [] : ["the script structure changed"], meta);
    await capture(ed, evidence, { ...meta, surface: "code-mode", state: "source" }, 1440);
    await capture(ed, evidence, { ...meta, surface: "code-mode", state: "source" }, 640);
    await setWebviewSize(ed, 1440, HEIGHT);
    assert(await press(ed, '[data-key="source:strings"]'), "no show-strings action");
    evidence.check("show strings restores the literal", (await source()).includes(LONG) ? [] : ["still folded"], meta);
    if (await exists(ed, '[data-key="payload:expand"]')) evidence.check("long output is folded", (await textOf(ed, "main")).includes("x".repeat(20000)) ? ["the whole output is shown"] : [], meta);
    else evidence.skip("long output fold", "no expand action for this output");
    assert(await press(ed, '[data-key^="trace.openPayload::"][data-key*=":code:"]', { wait: 2500 }), "no Open code action");
    // The document opens beside the call's own tab, so look at every group.
    const opened = await workbench(ed, `({ tabs: [...document.querySelectorAll('.part.editor .tab .label-name')].map((e) => e.textContent), text: [...document.querySelectorAll('.part.editor .editor-instance .view-lines')].map((e) => e.textContent).join(' ') })`);
    evidence.check("Open code opens a typed document", opened.tabs.some((t) => /\.py\b/.test(t)) ? [] : [`tabs ${opened.tabs.join()}`], meta);
    evidence.check("Open code is the unfolded original", opened.text.replace(/\u00a0/g, " ").includes(LONG) ? [] : ["the editor shows a folded or different text"], meta);
  });
  // Back to one editor group with the Control Center in it.
  await step(ed, evidence, "return to the control center", async () => {
    await runCommand(ed, "View: Close All Editors");
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(2500);
  });
}

/** The routing editor tab of one workload: add, reorder by keyboard, Discard restores, Save persists. */
export async function routing(ed, evidence, meta) {
  await step(ed, evidence, "routing editor", async () => {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "subagent");
    assert(await section(ed, "routing"), "no routing tab");
    const openEditor = async () => {
      assert(await press(ed, '[data-key^="ui.editor.routing::coding:"]'), "no Edit models button");
      await waitForm(ed, ".cm-route");
    };
    const rows = () => inForm(ed, `[...document.querySelectorAll('li[data-route-row]')].map((e) => e.getAttribute('data-route-row'))`);
    await openEditor();
    evidence.check("routing search control", (await inForm(ed, `!!document.querySelector('.cm-route input[type="search"]')`)) ? [] : ["missing"], meta);
    evidence.check("save disabled until edited", (await inForm(ed, `document.querySelector('[data-key="editor:submit"]')?.disabled ?? true`)) ? [] : ["Save is enabled on an untouched route"], meta);
    const adds = `[...document.querySelectorAll('[data-key^="routing:add:"]')].filter((e) => !e.disabled && e.getAttribute('aria-disabled') !== 'true')`;
    const before = await rows();
    for (let i = 0; i < 2; i++) {
      const next = await inForm(ed, `${adds}[0]?.getAttribute('data-key') ?? ''`);
      assert(next, "no model can be added (are the fixture profiles discovered?)");
      assert(await pressForm(ed, `[data-key="${next}"]`, { wait: 500 }), "the model button is gone");
    }
    const added = await rows();
    evidence.check("adds models in order", added.length === before.length + 2 ? [] : [`rows ${added.join()}`], meta);
    await inForm(ed, `document.querySelector(${q(`[data-key="routing:up:${added.at(-1)}"]`)}).focus()`);
    await enter(ed);
    await sleep(500);
    evidence.check("keyboard reorder", (await rows()).at(-2) === added.at(-1) ? [] : [`rows ${(await rows()).join()}`], meta);
    await evidence.shot(ed, { ...meta, surface: "routing", state: "edited", width: 1440 });
    await discardDraft(ed);
    await openEditor();
    evidence.check("discard restores the saved route", (await rows()).join() === before.join() ? [] : [`rows ${(await rows()).join()}`], meta);
    const one = await inForm(ed, `${adds}[0]?.getAttribute('data-key') ?? ''`);
    await pressForm(ed, `[data-key="${one}"]`);
    const chosen = await rows();
    assert(await pressForm(ed, '[data-key="editor:submit"]', { wait: 1500 }), "no Save");
    await openEditor();
    evidence.check("saved route persists", (await rows()).join() === chosen.join() ? [] : [`rows ${(await rows()).join()}`], meta);
    await pressForm(ed, '[data-key="editor:close"]');
  });
}
