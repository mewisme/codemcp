// DR6 OAuth client editor (audit 05): the prerequisite shown before typing when OAuth is off, a real review and save
// against the running development-loopback origin, and recovery when OAuth stops between review and confirm (draft kept,
// localized banner, retry). The one-time secret is never screenshotted or logged.
// usage: node integration-tests/visual/dr6-oauth.mjs --out <dir> [--locale en|vi] [--theme dark]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { answer, closeAll, dialogText, formState, openEditor, pressKey, typeInto, withForm } from "./dr5-kit.mjs";
import { freePort, oauthSeed } from "./oauth-client.mjs";
import { close, command, focusTab, key, LOCALE, measure, openWindow, sleep, start, step, t, title, webviewRect } from "./dr6-kit.mjs";

const log = start("oauth");
const REDIRECT = "https://dr6-client.example.invalid/callback";

/** Whether any gateway OAuth file holds the word (client names and redirect URIs are stored there; secrets are hashed). */
const stored = (ed, word) => {
  const walk = (dir) => readdirSync(dir).some((n) => { const p = join(dir, n); try { return statSync(p).isDirectory() ? walk(p) : readFileSync(p).includes(word); } catch { return false; } });
  return walk(join(ed.work, "state"));
};
const review = async () => (await formState(ed))?.review;
const formText = (ed) => withForm(ed, (p) => p.eval("document.querySelector('.cm-editor').innerText"));
/** Closes the one-time reveal by its last button without reading it. */
async function dismissReveal(ed) {
  await sleep(1500);
  const shown = await withForm(ed, (p) => p.eval("(() => { const d = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0); if (!d) return false; setTimeout(() => [...d.querySelectorAll('button')].at(-1)?.click(), 30); return true; })()")).catch(() => false);
  if (!shown && await dialogText(ed).catch(() => null)) await key(ed, "Escape", { code: "Escape", vk: 27 });
  await sleep(1500);
  return shown;
}

let ed = await openWindow();
try {
  await step(ed, log, "OAuth off", async () => {
    await openEditor(ed, "oauth-client");
    const text = await formText(ed);
    log.check("off: the prerequisite is shown with a way to set it up", text.includes(t("web.editor.oauth_client.needs_oauth")) && text.includes(t("web.editor.oauth_client.open_setup")), text.slice(0, 500));
    await measure(ed, log, "form", "oauth-off", [640, 1440], { shot: false });
    await typeInto(ed, '[data-field="name"]', "dr6 kept");
    await withForm(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll('.cm-editor button')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("web.editor.oauth_client.open_setup"))})); setTimeout(() => b.click(), 30); return true; })()`));
    await sleep(2500);
    await log.shot(ed, `oauth-setup-destination__${LOCALE}`);
    await closeAll(ed);
  });
} finally {
  await close(ed);
}

const port = await freePort();
ed = await openWindow({ seed: oauthSeed(`http://127.0.0.1:${port}`, port) });
try {
  const fill = async (name) => {
    await openEditor(ed, "oauth-client").catch(async (e) => {
      log.note("open retried", `${name}: ${e.message}`);
      await log.shot(ed, `oauth-open-failed-${name}__${LOCALE}`);
      await openEditor(ed, "oauth-client");
    });
    await typeInto(ed, '[data-field="name"]', name);
    await typeInto(ed, '[data-field="uri.0"]', REDIRECT);
    // pressKey is false while the frame is not attachable or the button is briefly disabled.
    let pressed = false;
    const end = Date.now() + 15000;
    while (Date.now() < end && !await review()) {
      if (!pressed) pressed = await pressKey(ed, "submit");
      await sleep(400);
    }
    if (!await review()) throw new Error(`no review (submit pressed: ${pressed}): ${JSON.stringify(await formState(ed))}`);
  };

  await step(ed, log, "OAuth success", async () => {
    await fill("dr6-success");
    log.check("success: nothing created at the review", !stored(ed, "dr6-success"));
    await measure(ed, log, "form", "oauth-review", [640, 1440], { shot: false });
    await pressKey(ed, "confirm");
    const revealed = await dismissReveal(ed);
    log.check("success: the client is created and its secret shown once", revealed && stored(ed, "dr6-success"), { revealed });
    await log.shot(ed, `oauth-saved__${LOCALE}`);
    await closeAll(ed);
  });

  await step(ed, log, "OAuth stops mid-flow and recovers", async () => {
    await fill("dr6-recovery");
    const heading = (await formState(ed)).heading;
    await command(ed, title("oauth.disable")).catch(async (e) => { log.note("command retried", e.message); await sleep(1500); await command(ed, title("oauth.disable")); });
    await sleep(1500);
    if (await dialogText(ed).catch(() => null)) await key(ed, "Enter", { code: "Enter", vk: 13 });
    await sleep(2500);
    await focusTab(ed, heading).catch(() => undefined);
    await pressKey(ed, "confirm");
    await sleep(2500);
    const state = await formState(ed);
    const text = await formText(ed);
    log.check("stopped: localized banner, draft kept, nothing created", text.includes(t("web.editor.oauth_client.draft_kept")) && Object.values(state.values).includes(REDIRECT) && !stored(ed, "dr6-recovery"), state);
    await measure(ed, log, "form", "oauth-stopped", [640, 1440], { shot: false });
    await command(ed, title("oauth.enable"));
    await sleep(1500);
    const asked = await dialogText(ed).catch(() => null);
    if (asked) { log.note("enable asked", asked.slice(0, 200)); if (!await answer(ed, "", { last: true })) await key(ed, "Enter", { code: "Enter", vk: 13 }); }
    await sleep(3000);
    await focusTab(ed, heading).catch(() => undefined);
    await withForm(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll('.cm-editor button')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("web.editor.oauth_client.check_again"))})); b?.click(); return !!b; })()`));
    await sleep(2000);
    await log.shot(ed, `oauth-recovered__${LOCALE}`, await webviewRect(ed));
    await pressKey(ed, "submit");
    await sleep(2500);
    if (await review()) await pressKey(ed, "confirm");
    const revealed = await dismissReveal(ed);
    log.check("recovered: the same draft saves", revealed && stored(ed, "dr6-recovery"), { revealed, state: await formState(ed) });
    await closeAll(ed);
  });
} finally {
  await close(ed);
  log.done();
}
