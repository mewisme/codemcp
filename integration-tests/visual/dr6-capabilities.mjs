// DR6 capabilities: MCP servers over stdio and HTTP fixtures (added through the editor, trusted, connected), 60 + 120 tools
// all reachable with filters (P3), lock and removal dialogs, conflict reload confirmation (07), trust withdrawn and the
// feature disabled after a review (10), and the pages at 640/1440.
// usage: node integration-tests/visual/dr6-capabilities.mjs --out <dir> [--locale en|vi] [--theme dark]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answer, choose, closeAll, dialogText, formState, openEditor, pressKey, typeInto, withForm } from "./dr5-kit.mjs";
import { evaluate, setFixture } from "./harness.mjs";
import { startHttp } from "./dr6-mcp-fixture.mjs";
import { center, close, command, enter, escape, focusTab, LOCALE, measure, openWindow, pressAction, root, setWebviewSize, clearWebviewSize, sleep, start, step, surfaceDialog, t, title, typeAt, withCC } from "./dr6-kit.mjs";

const log = start("capabilities");
const http = await startHttp(120);
const ed = await openWindow();
const mcpFile = join(ed.folder, ".agents", "mcp.json");
const read = () => (existsSync(mcpFile) ? readFileSync(mcpFile, "utf8") : "");
const write = (servers) => { mkdirSync(join(ed.folder, ".agents"), { recursive: true }); writeFileSync(mcpFile, `${JSON.stringify({ schemaVersion: 1, servers }, null, 2)}\n`); };
const fixtureServer = { transport: "stdio", command: "node", args: [join(root, "integration-tests/visual/dr6-mcp-fixture.mjs"), "--tools", "60"] };
const cc = (expr) => withCC(ed, (p) => p.eval(expr));
const mainText = () => cc("document.querySelector('main').innerText");

async function capTab(name) {
  await center(ed, "capabilities");
  const ok = await cc(`(() => { const b = [...document.querySelectorAll('[role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t(name === "diagnostics" ? "common.diagnostics" : `capabilities.tab.${name}`))})); if (!b) return false; for (const type of ['mousedown', 'mouseup', 'click']) b.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return true; })()`);
  if (!ok) throw new Error(`no ${name} tab`);
  await sleep(1500);
}
async function selectServer(alias) {
  await pressAction(ed, "ui.capabilities.select", alias);
  await sleep(1200);
  const current = await cc(`[...document.querySelectorAll('main [aria-current="true"]')].map((e) => e.textContent.trim())`);
  if (!current.includes(alias)) throw new Error(`selected ${alias}, current row is ${JSON.stringify(current)}`);
}
/** Picks an option of the page's own choice dialog and confirms it; falls back to a native surface. */
async function pick(label) {
  const inPage = await cc(`(() => { const o = [...document.querySelectorAll('[role=dialog] label')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(label)})); if (!o) return false; o.click(); const b = [...o.closest('[role=dialog]').querySelectorAll('button')].at(-1); setTimeout(() => b.click(), 200); return true; })()`);
  if (inPage) await sleep(900);
  else await answer(ed, label);
  return inPage;
}
/** Every surface a message can be on: page dialog, modal, Quick Pick, notification toasts. */
const messages = () => evaluate(ed, "[...document.querySelectorAll('.monaco-dialog-box, .quick-input-widget, .notifications-toasts .notification-list-item')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText)");
/** Answers a confirmation wherever it is (page, modal or Quick Pick) with its last button; records the words. */
async function confirm(name) {
  await sleep(1200);
  const text = await surfaceDialog(ed, "cc") ?? await dialogText(ed);
  if (!text) {
    // A long change opens as a read-only document with its question in a notification.
    await sleep(3000);
    const toast = await messages();
    if (!toast.length) return log.note(`${name}: no confirmation`, null);
    log.note(`${name}: confirmation`, toast);
    await log.shot(ed, `${name}__${LOCALE}`);
    await evaluate(ed, "(() => { const b = [...document.querySelectorAll('.notifications-toasts .monaco-button')].find((e) => e.getBoundingClientRect().width > 0); setTimeout(() => b?.click(), 30); return !!b; })()");
    return sleep(1500);
  }
  log.note(`${name}: confirmation`, text.slice(0, 500));
  await log.shot(ed, `${name}__${LOCALE}`);
  const pressed = await cc("(() => { const d = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0); const b = d && [...d.querySelectorAll('button')].at(-1); if (!b) return false; setTimeout(() => b.click(), 30); return true; })()").catch(() => false);
  if (!pressed) await enter(ed);
  await sleep(1500);
}
const review = async () => (await formState(ed))?.review;
async function toReview() {
  await pressKey(ed, "submit");
  const end = Date.now() + 15000;
  while (Date.now() < end && !await review()) await sleep(400);
  if (!await review()) throw new Error(`no review: ${JSON.stringify(await formState(ed))}`);
}

try {
  write({ "dr6-stdio": fixtureServer });
  await sleep(2500);

  await step(ed, log, "add HTTP server through the editor", async () => {
    await openEditor(ed, "mcp-server");
    await choose(ed, '[data-field="destination"]', t("capabilities.scope.project"));
    await typeInto(ed, '[data-field="id"]', "dr6-http");
    await withForm(ed, (p) => p.eval(`(() => { const l = [...document.querySelectorAll('.cm-editor label')].find((e) => e.textContent.trim() === ${JSON.stringify(t("web.editor.mcp.http"))}); (l?.htmlFor ? document.getElementById(l.htmlFor) : l?.querySelector('[role=radio]'))?.click(); return !!l; })()`));
    await sleep(600);
    await typeInto(ed, '[data-field="url"]', http.url);
    await measure(ed, log, "form", "mcp-http-form");
    await toReview();
    log.check("mcp http: nothing written at the review", !read().includes("dr6-http"));
    await measure(ed, log, "form", "mcp-http-review");
    await pressKey(ed, "confirm");
    await sleep(3000);
    log.check("mcp http: confirmed once, the other server stays", read().includes("dr6-http") && read().includes("dr6-stdio"), read());
    await closeAll(ed);
  });

  for (const alias of ["dr6-stdio", "dr6-http"]) await step(ed, log, `trust and connect ${alias}`, async () => {
    await capTab("servers");
    await selectServer(alias);
    await pressAction(ed, "capabilities.server.trust");
    await confirm(`trust-${alias}`);
    await selectServer(alias).catch(() => undefined);
    await pressAction(ed, "capabilities.server.connect").catch((e) => log.note(`connect ${alias}: nothing to press`, String(e.message)));
    await sleep(3000);
    await measure(ed, log, "cc", `server-${alias}`);
  });
  log.check("mcp http: the HTTP fixture was reached", http.requests() > 0, { requests: http.requests() });

  await step(ed, log, "every tool reachable", async () => {
    await capTab("tools");
    await setWebviewSize(ed, 1440, 900);
    log.note("tools: controls", await cc("[...document.querySelectorAll('main [role=combobox], main input, main [data-key^=\"pick:\"]')].map((e) => e.getAttribute('aria-label') ?? e.getAttribute('placeholder') ?? e.textContent.trim())"));
    const missing = [];
    for (const name of ["tool_059", "tool_119"]) {
      const search = "main input[type=search], main input[placeholder]";
      await typeAt(ed, "cc", search, name);
      await sleep(1000);
      if (!(await mainText()).includes(name)) missing.push(name);
    }
    log.check("tools: results past 50 and 100 are reachable", missing.length === 0, { missing, text: (await mainText()).slice(0, 500) });
    await typeAt(ed, "cc", "main input[type=search], main input[placeholder]", "");
    await clearWebviewSize(ed);
    await measure(ed, log, "cc", "capabilities-tools");
  });

  await step(ed, log, "tool pages and filters", async () => {
    await capTab("tools");
    const pageText = () => cc("document.querySelector('main').innerText");
    const range = async () => (await pageText()).split("\n").filter((l) => /\d+\s*[–-]\s*\d+|^\d+ /.test(l)).slice(0, 4);
    const seen = [await range()];
    for (let page = 1; page <= 4; page++) {
      const moved = await pressAction(ed, "ui.capabilities.page", `tools:${page}`).then(() => true, () => false);
      if (!moved) break;
      await sleep(1000);
      seen.push(await range());
    }
    const last = await pageText();
    log.check("tools: the pager reaches the last page past 100 and 200", seen.length >= 3 && last.includes("mcp__"), { seen });
    await measure(ed, log, "cc", "tools-last-page");
    for (const [key, value] of [["origin", "upstream"], ["origin", "all"]]) {
      const pressed = await pressAction(ed, "ui.capabilities.filter", `${key}:${value}`).then(() => true, (e) => String(e.message));
      await sleep(1000);
      log.note(`filter ${key}:${value}`, { pressed, head: (await pageText()).slice(0, 420) });
    }
    log.note("filter keys", await cc("[...document.querySelectorAll('main [data-key*=\"capabilities.filter\"]')].map((e) => e.dataset.key)"));
  });

  await step(ed, log, "hidden tools link to their profile", async () => {
    mkdirSync(join(ed.folder, ".agents", "profiles"), { recursive: true });
    writeFileSync(join(ed.folder, ".agents", "profiles", "quiet.json"), JSON.stringify({ schemaVersion: 1, description: "Read files only", include: ["read_file"] }, null, 2));
    await sleep(3000);
    await capTab("profiles");
    await pressAction(ed, "capabilities.profile.forCaller");
    await sleep(1500);
    await log.shot(ed, `profile-choice__${LOCALE}`);
    log.check("profiles: the choice is offered", await pick("quiet"), await messages());
    await confirm("profile-apply");
    await sleep(3000);
    await measure(ed, log, "cc", "profiles-default-quiet");
    await capTab("tools");
    await pressAction(ed, "ui.capabilities.filter", "visibility:hidden");
    await sleep(1500);
    const text = await mainText();
    await measure(ed, log, "cc", "tools-hidden");
    const linked = await cc("[...document.querySelectorAll('main button[data-key^=\"ui.capabilities.definition\"], main button[data-key^=\"ui.capabilities.tab\"]:not([role=tab])')].map((e) => [e.dataset.key, e.textContent.trim()]).slice(0, 4)");
    log.check("tools: hidden tools show why and link to the profile", linked.length > 0, { linked, head: text.slice(0, 600) });
    await pressAction(ed, "ui.capabilities.filter", "visibility:all");
    await capTab("profiles");
    await pressAction(ed, "capabilities.profile.forCaller");
    await sleep(1500);
    log.note("profile reset choice", await messages());
    await escape(ed);
  });

  for (const tab of ["overview", "servers", "definitions", "profiles", "bundles", "diagnostics"]) await step(ed, log, `capabilities ${tab}`, async () => {
    await capTab(tab);
    await measure(ed, log, "cc", `capabilities-${tab}`);
  });

  await step(ed, log, "lock review", async () => {
    await capTab("servers");
    await selectServer("dr6-stdio");
    await pressAction(ed, "capabilities.server.lock");
    await sleep(3000);
    const shown = await messages();
    log.check("lock: the change is reviewed before writing", shown.length > 0 && !existsSync(join(ed.folder, ".agents", "capabilities.lock.json")), { shown });
    await log.shot(ed, `lock-review__${LOCALE}`);
    await command(ed, "Notifications: Clear All Notifications").catch(() => undefined);
    await closeAll(ed);
  });

  await step(ed, log, "installed bundle and its removal dialog", async () => {
    mkdirSync(join(ed.folder, ".agents", "bundles"), { recursive: true });
    writeFileSync(join(ed.folder, ".agents", "bundles", "dr6-kit.json"), JSON.stringify({ schemaVersion: 1, description: "DR6 bundle", version: "1.0.0", license: "MIT", files: [{ path: "rules/dr6-bundle.md", content: "Keep it short.\n" }], servers: {}, requires: [] }, null, 2));
    await sleep(3000);
    await capTab("bundles");
    await pressAction(ed, "capabilities.bundle.apply:");
    await sleep(2500);
    const first = await surfaceDialog(ed, "cc") ?? await dialogText(ed);
    log.note("bundle apply: first surface", first?.slice(0, 700));
    if (first?.includes(t("capabilities.scope.project"))) await pick(t("capabilities.scope.project"));
    await confirm("bundle-apply");
    await sleep(3000);
    log.note("bundle apply: after", await messages());
    await capTab("bundles");
    await measure(ed, log, "cc", "bundles-installed");
    await pressAction(ed, "capabilities.bundle.remove");
    await sleep(2000);
    const dialog = await surfaceDialog(ed, "cc") ?? await dialogText(ed);
    log.check("bundle: removal asks first", !!dialog, { dialog: dialog?.slice(0, 700), messages: await messages() });
    if (dialog) { await log.shot(ed, `bundle-removal__${LOCALE}`); await escape(ed); }
  });

  await step(ed, log, "caller profiles and capped attention from a fixture", async () => {
    const fixture = JSON.parse(readFileSync(join(root, "integration-tests/visual/capabilities-fixture.json"), "utf8"));
    const server = fixture.capSnapshot.servers.find((s) => s.id === "invalid");
    const many = Array.from({ length: 60 }, (_, i) => ({ ...server, id: `broken-${i}`, alias: `broken-${String(i).padStart(2, "0")}` }));
    fixture.capSnapshot.servers.push(...many);
    await setFixture(ed, fixture);
    try {
      await capTab("profiles");
      await measure(ed, log, "cc", "fixture-profiles");
      await capTab("overview");
      const first = await mainText();
      await measure(ed, log, "cc", "attention-first-page");
      await pressAction(ed, "ui.capabilities.page", "attention:1");
      await sleep(1000);
      const second = await mainText();
      log.check("overview: attention past 50 is reachable", !first.includes("broken-59") && second.includes("broken-59"), { second: second.slice(-700) });
      await measure(ed, log, "cc", "attention-second-page");
    } finally {
      await setFixture(ed, undefined);
    }
  });

  /** Drops a draft that conflicts with the file, through the page's own Reload and its confirmation. */
  const reload = async () => {
    await pressKey(ed, "reload");
    await sleep(1200);
    await withForm(ed, (p) => p.eval("(() => { const d = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0); const b = d && [...d.querySelectorAll('button')].at(-1); setTimeout(() => b?.click(), 30); return !!b; })()"));
    await sleep(2000);
  };
  const editHttp = async () => {
    await capTab("servers");
    await selectServer("dr6-http");
    await pressAction(ed, "capabilities.server.edit");
    await sleep(2000);
    if ((await formState(ed))?.conflict) await reload();
  };

  await step(ed, log, "conflict reload asks first", async () => {
    await editHttp();
    await typeInto(ed, '[data-field="url"]', `${http.url}?mine=1`);
    await toReview();
    write({ "dr6-stdio": fixtureServer, "dr6-http": { transport: "streamableHttp", url: `${http.url}?theirs=1` } });
    await sleep(1500);
    await pressKey(ed, "confirm");
    await sleep(2500);
    let state = await formState(ed);
    log.check("conflict: the other writer's file is kept", read().includes("theirs=1") && !read().includes("mine=1"), { state, file: read() });
    await measure(ed, log, "form", "mcp-changed-under-review");
    if (!state?.conflict) {
      await pressKey(ed, "submit");
      await sleep(2500);
      state = await formState(ed);
    }
    log.check("conflict: the draft is told apart from the file", state?.conflict === true && read().includes("theirs=1"), state);
    await measure(ed, log, "form", "mcp-conflict");
    await pressKey(ed, "reload");
    await sleep(1200);
    const dialog = await surfaceDialog(ed, "form") ?? await dialogText(ed);
    log.check("conflict: reload confirms before dropping the draft", !!dialog, dialog);
    if (dialog) { await log.shot(ed, `conflict-reload-dialog__${LOCALE}`); await escape(ed); await sleep(800); }
    log.check("conflict: Escape keeps my text", Object.values((await formState(ed))?.values ?? {}).some((v) => String(v).includes("mine=1")) || !!(await formState(ed))?.conflict, await formState(ed));
    await reload();
    await closeAll(ed);
  });

  await step(ed, log, "trust withdrawn after review", async () => {
    // Trust the current definition first: the conflict above rewrote the file, which already dropped it.
    write({ "dr6-stdio": fixtureServer, "dr6-http": { transport: "streamableHttp", url: http.url } });
    await sleep(2500);
    await capTab("servers");
    await selectServer("dr6-http");
    await pressAction(ed, "capabilities.server.trust");
    await confirm("trust-again-dr6-http");
    await editHttp();
    await typeInto(ed, '[data-field="url"]', `${http.url}?revoked=1`);
    await toReview();
    await command(ed, title("capabilities.revokeServer"));
    await answer(ed, "dr6-http");
    await sleep(2500);
    log.note("revoke: confirmation", (await dialogText(ed))?.slice(0, 500));
    await answer(ed, t("capabilities.revoke.confirm"));
    await sleep(2500);
    log.check("trust: revoked while the review is open", !(await dialogText(ed)));
    await focusTab(ed, "dr6-http");
    await pressKey(ed, "confirm");
    await sleep(3000);
    const state = await formState(ed);
    log.check("trust withdrawn: the confirmation is asked again, nothing written", !read().includes("revoked=1") && !!state?.review, { state, banner: state?.banner, file: read() });
    await log.shot(ed, `trust-withdrawn__${LOCALE}`);
    await closeAll(ed);
  });

  await step(ed, log, "disabled after review", async () => {
    await editHttp();
    await typeInto(ed, '[data-field="url"]', `${http.url}?disabled=1`);
    await toReview();
    const settings = JSON.parse(readFileSync(ed.settingsPath, "utf8"));
    writeFileSync(ed.settingsPath, JSON.stringify({ ...settings, "codemcp.capabilities.enabled": false }, null, 2));
    await sleep(4000);
    await focusTab(ed, "dr6-http");
    await pressKey(ed, "confirm");
    await sleep(3000);
    const after = await formState(ed);
    const text = await withForm(ed, (p) => p.eval("document.querySelector('.cm-editor').innerText")).catch(() => "");
    log.check("disabled: the change is explained (saved only, or asked again)", /disabled|turned off|tắt|enable|bật/i.test(text) || !after, { after, text: text.slice(0, 600), file: read() });
    await log.shot(ed, `disabled-after-review__${LOCALE}`);
    await closeAll(ed);
    await capTab("servers");
    const links = await cc("[...document.querySelectorAll('main button, main a')].map((e) => e.textContent.trim()).filter(Boolean)");
    log.check("disabled: the page leads to the setting", links.some((l) => /setting|cài đặt/i.test(l)), links);
    await measure(ed, log, "cc", "capabilities-disabled");
  });
} finally {
  await close(ed);
  await http.close();
  log.done();
}
