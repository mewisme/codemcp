// DR6: the dialog that adds an account to a model endpoint asks a label and a limit on the page itself, and never a key.
// usage: node integration-tests/visual/dr6-pages-p3.mjs --out <dir> [--locale en|vi] [--version 1.151.1]
import { clickTabClose, fill, openEditor, tabs, pressKey, withForm } from "./dr5-kit.mjs";
import { center, close, DIALOG, escape, LOCALE, openWindow, setWebviewSize, clearWebviewSize, sleep, start, step, pressAction, surfaceDialog, t, webviewRect, withCC, evaluate } from "./dr6-kit.mjs";

const log = start("pages-p3");
const ed = await openWindow({});
const cc = (expr) => withCC(ed, (p) => p.eval(expr));
const native = () => evaluate(ed, `(() => [...document.querySelectorAll('.quick-input-widget, .notification-toast, .monaco-dialog-box')].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.innerText.slice(0, 500)).join(' || '))()`);
const openDialog = () => surfaceDialog(ed, "cc");

try {
  await step(ed, log, "account dialog", async () => {
    await openEditor(ed, "profile");
    await fill(ed, "profile", "dr6acct");
    await pressKey(ed, "submit");
    await sleep(2000);
    const pick = () => withForm(ed, (p) => p.eval(`(() => { const d = document.querySelector("[role=dialog],[role=alertdialog]"); if (!d) return null; const r = [...d.querySelectorAll("[role=radio]")]; r[1]?.click(); setTimeout(() => [...d.querySelectorAll("button")].at(-1)?.click(), 200); return d.innerText; })()`));
    log.note("profile key choice", await pick());
    await log.shot(ed, `profile-after-save__${LOCALE}`);
    await sleep(2000);
    log.note("profile: tabs", await tabs(ed));
    if ((await tabs(ed)).length > 1) await clickTabClose(ed);
    await center(ed, "subagent");
    await cc(`(() => { const b = [...document.querySelectorAll("[role=tab]")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("presentation.subagent_page.models_and_providers"))})); for (const type of ["mousedown", "mouseup", "click"]) b?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return !!b; })()`);
    await sleep(1500);
    await log.shot(ed, `endpoints-page__${LOCALE}`, await webviewRect(ed));
    log.note("endpoint actions", await cc(`[...document.querySelectorAll("main button, main [data-key]")].map((e) => (e.dataset.key || "") + " " + e.textContent.trim().slice(0, 30)).slice(0, 40)`));
    await pressAction(ed, "ui.endpoints.nav", ":open:");
    await pressAction(ed, "models.endpoint.addAccount").catch(async (e) => { log.note("account press", e.message); await cc(`(() => { const b = [...document.querySelectorAll("main button, main a")].find((x) => /add an account|thêm tài khoản/i.test(x.textContent)); if (b) setTimeout(() => b.click(), 30); return !!b; })()`); });
    await sleep(1500);
    const d = await openDialog();
    log.check("account: one dialog asks label and concurrency", !!d, { d, native: await native() });
    if (!d) return;
    const fields = await cc(`[...(${DIALOG}).querySelectorAll('input')].map((e) => ({ type: e.type, value: e.value }))`);
    log.check("account: two plain fields, no secret field", fields.length === 2 && fields.every((f) => f.type !== "password"), fields);
    await setWebviewSize(ed, 640, 900);
    await sleep(700);
    await log.shot(ed, `account-dialog__${LOCALE}__640`, await webviewRect(ed));
    await clearWebviewSize(ed);
    await escape(ed);
  });
} finally {
  await close(ed);
  log.done();
}
