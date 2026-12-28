// DR6 editors: all eight form editors (form and review) at 640 and 1440, the Bearer two-group layout at 640 (P3),
// Bearer consent after a policy change (audit 02: zero writes), the Named review and the profile URL impact.
// usage: node integration-tests/visual/dr6-editors.mjs --out <dir> [--locale en|vi] [--theme dark] [--only <kind>,bearer-layout,policy,named,profile-url,override]
// Run bearer-layout,policy and override on their own: drafts left by the editor loop turn a reopen into a resume question.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answer, closeAll, dialogText, ENTRIES, fill, formState, KINDS, openEditor, pressKey, withForm } from "./dr5-kit.mjs";
import { oauthSeed, freePort } from "./oauth-client.mjs";
import { arg, close, command, escape, LOCALE, measure, openWindow, setWebviewSize, clearWebviewSize, sleep, start, step, surfaceDialog, t, title, typeAt, center, pressAction, focusTab, withCC } from "./dr6-kit.mjs";

const log = start("editors");
const kinds = KINDS;
/** Editors that save without asking: every other one must show a review before writing. */
const NO_REVIEW = new Set(["gateway", "profile", "model", "routing"]);
const only = arg("--only")?.split(",");
const want = (n) => !only || only.includes(n);
// Authentication remembers its tab, so "Manage tokens" is only there on the first visit.
ENTRIES.bearer.press = [{ optional: "presentation.auth.manage_tokens" }, "presentation.tokens.create_token"];
ENTRIES.named.fill = { "cloudflare.named.teamDomain": "dr6.cloudflareaccess.com", "cloudflare.named.allowedOrigins": "https://dr6.example.invalid" };
const port = await freePort();
// OAuth runs (development loopback) so its client editor reaches a real review.
const ed = await openWindow({ seed: oauthSeed(`http://127.0.0.1:${port}`, port) });
const tokensFile = join(ed.work, "state", "tokens.json");
const tokensText = () => (existsSync(tokensFile) ? readFileSync(tokensFile, "utf8") : "");
const review = async () => (await formState(ed))?.review;

/** The endpoint and model other editors need: the kit's own submit cannot answer the "needs a key?" question. */
async function makeNeeds(kind) {
  for (const need of ENTRIES[kind].needs ?? []) {
    await makeNeeds(need);
    if ((ed.prepared ??= new Set()).has(need)) continue;
    await openEditor(ed, need);
    await fill(ed, need, `dr6need${need}`);
    await pressKey(ed, "submit");
    for (let i = 0; i < 12 && await formState(ed); i++) {
      await sleep(900);
      if (await dialogText(ed).catch(() => null)) await answer(ed, t("editor.profile.create_without_key"));
      else if (await review()) await pressKey(ed, "confirm");
      else if ((await formState(ed))?.pending === false) break;
    }
    ed.prepared.add(need);
    await closeAll(ed);
  }
}

/** Submits and stops at the review (or a dialog), which is measured, then left without confirming. */
async function toReview(kind) {
  const before = (await formState(ed))?.heading;
  const missing = async (detail) => (NO_REVIEW.has(kind) ? log.note(`${kind}: no review`, detail) : log.check(`${kind}: a review is shown before writing`, false, detail));
  if (!await pressKey(ed, "submit")) return missing({ state: await formState(ed) });
  await sleep(1500);
  const state = await formState(ed);
  if (state?.review) {
    await measure(ed, log, "form", `editor-${kind}-review`);
    await pressKey(ed, "back");
    return;
  }
  const dialog = await dialogText(ed).catch(() => null);
  if (dialog) { log.note(`${kind}: dialog before writing`, dialog.split("\n")[0]); await log.shot(ed, `editor-${kind}-dialog__${LOCALE}`); await escape(ed); return; }
  await missing({ applied: state?.heading !== before, banner: state?.banner });
}

try {
  if (want("bearer-layout") || kinds.some(want)) {
    for (const kind of kinds.filter(want)) {
      await step(ed, log, `editor ${kind}`, async () => {
        await makeNeeds(kind);
        await openEditor(ed, kind);
        await fill(ed, kind, `dr6${kind.replace(/[^a-z]/g, "")}`);
        await measure(ed, log, "form", `editor-${kind}`);
        await toReview(kind);
        await closeAll(ed);
      });
    }
  }

  if (want("bearer-layout")) await step(ed, log, "bearer layout", async () => {
    await openEditor(ed, "bearer");
    for (const width of [640, 1440]) {
      await setWebviewSize(ed, width, 900);
      await sleep(600);
      const g = await withForm(ed, (p) => p.eval("[...document.querySelectorAll('.cm-editor-groups > section')].map((s) => { const r = s.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; })"));
      const effective = await withForm(ed, (p) => p.eval("(() => { const s = document.querySelector('.cm-editor-groups + section'); return s ? Math.round(s.getBoundingClientRect().y) : null; })()"));
      const pair = g.length >= 2 && g[0].y === g[1].y && g[0].x < g[1].x;
      log.check(`bearer ${width}: two upper groups side by side, effective rights below`, pair && effective !== null && effective > g[0].y, { groups: g, effective });
      await log.shot(ed, `bearer-layout__${LOCALE}__${width}`);
    }
    await clearWebviewSize(ed);
    await closeAll(ed);
  });

  if (want("policy")) await step(ed, log, "bearer policy change", async () => {
    // Permission modes belong to the active workspace; without one the change below is refused.
    await command(ed, "CodeMCP: Activate Here");
    await sleep(2500);
    await openEditor(ed, "bearer");
    await fill(ed, "bearer", "dr6policy");
    // Ask for write on Local: the read-only mode below removes it.
    await withForm(ed, (p) => p.eval("(() => { for (const id of ['bearer-connection-local', 'bearer-scope-read', 'bearer-scope-write']) { const b = document.getElementById(id); if (b && b.getAttribute('aria-checked') !== 'true') b.click(); } return true; })()"));
    await sleep(700);
    await pressKey(ed, "submit");
    await sleep(1500);
    if (!await review()) throw new Error(`no review: ${JSON.stringify(await formState(ed))}`);
    const heading = (await formState(ed)).heading;
    const before = await withForm(ed, (p) => p.eval("document.querySelector('.cm-editor').innerText"));
    await log.shot(ed, `bearer-policy-reviewed__${LOCALE}`);
    await command(ed, title("permissions.setMode"));
    if (!await answer(ed, t("presentation.copy.read_only"))) throw new Error("no permission mode picker");
    await sleep(2500);
    await focusTab(ed, heading).catch(() => undefined);
    await pressKey(ed, "confirm");
    await sleep(3000);
    const state = await formState(ed);
    const after = await withForm(ed, (p) => p.eval("document.querySelector('.cm-editor').innerText")).catch(() => "");
    const dialog = await dialogText(ed).catch(() => null);
    log.check("bearer: stale consent writes nothing", !tokensText().includes("dr6policy") && !dialog, { dialog });
    log.check("bearer: the change is explained and asked again", !!state && after !== before && state.banner !== "", { banner: state?.banner, review: state?.review });
    await log.shot(ed, `bearer-policy-stale__${LOCALE}`);
    await command(ed, title("permissions.setMode"));
    await answer(ed, t("presentation.copy.ask_for_approval"));
    await closeAll(ed);
  });

  if (want("named")) await step(ed, log, "named review", async () => {
    await openEditor(ed, "named");
    await fill(ed, "named", "dr6named");
    await typeAt(ed, "form", '[id="cloudflare.named.hostname"]', "dr6-named.example.com");
    await pressKey(ed, "submit");
    await sleep(1500);
    log.check("named: a review is shown before saving", !!await review(), await formState(ed));
    await measure(ed, log, "form", "named-review");
    log.check("named: nothing saved at the review", !readFileSync(ed.settingsPath, "utf8").includes("dr6-named"));
    await closeAll(ed);
  });

  if (want("profile-url")) await step(ed, log, "profile URL impact", async () => {
    await makeNeeds("model");
    await closeAll(ed);
    await center(ed, "subagent");
    await withCC(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll('[role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("presentation.subagent_page.models_and_providers"))})); for (const type of ['mousedown', 'mouseup', 'click']) b?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return !!b; })()`)).catch(() => undefined);
    await sleep(900);
    await pressAction(ed, "ui.endpoints.nav", ":open:");
    await pressAction(ed, "models.endpoint.edit");
    await sleep(2500);
    if (await surfaceDialog(ed, "cc")) await command(ed, "View: Focus Active Editor Group");
    await typeAt(ed, "form", '[data-key="profile:baseUrl"], [data-field="baseUrl"]', "https://dr6-moved.example.invalid/v1");
    await pressKey(ed, "submit");
    await sleep(1500);
    const text = await withForm(ed, (p) => p.eval("document.querySelector('.cm-editor').innerText"));
    log.check("profile: review names the new URL", text.includes("dr6-moved"), text.slice(0, 400));
    await measure(ed, log, "form", "profile-url-review");
    await closeAll(ed);
  });
  // Audit 01: a profile tab and a model tab of one endpoint, saved one after the other, keep both changes or say so.
  if (want("override")) await step(ed, log, "profile/model override", async () => {
    await makeNeeds("model");
    await closeAll(ed);
    await center(ed, "subagent");
    await withCC(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll('[role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("presentation.subagent_page.models_and_providers"))})); for (const type of ['mousedown', 'mouseup', 'click']) b?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return !!b; })()`));
    await sleep(900);
    await pressAction(ed, "ui.endpoints.nav", ":open:");
    await pressAction(ed, "models.endpoint.edit");
    await sleep(2500);
    const profileTab = (await formState(ed)).heading;
    const name = await withForm(ed, (p) => p.eval("(() => { const e = [...document.querySelectorAll('.cm-editor form input')].find((x) => x.value === 'dr6needprofile'); if (!e) return false; e.dataset.dr6 = 'name'; return true; })()"));
    if (!name) throw new Error("no profile name field");
    await typeAt(ed, "form", '[data-dr6="name"]', "dr6renamed");
    await openEditor(ed, "model");
    await fill(ed, "model", "dr6second");
    await pressKey(ed, "submit");
    await sleep(3000);
    await focusTab(ed, profileTab);
    await sleep(1500);
    await log.shot(ed, `override-profile-before-save__${LOCALE}`);
    await pressKey(ed, "submit");
    await sleep(3000);
    const state = await formState(ed);
    const stored = (word) => readdirSync(join(ed.work, "state"), { recursive: true }).some((f) => { try { return readFileSync(join(ed.work, "state", f), "utf8").includes(word); } catch { return false; } });
    const model = stored("dr6second"), renamed = stored("dr6renamed");
    log.check("override: both changes kept, or a conflict with the draft intact", model && (renamed || state?.conflict || !!state?.banner), { model, renamed, state });
    await log.shot(ed, `override-result__${LOCALE}`);
    await closeAll(ed);
  });
} finally {
  await close(ed);
  log.done();
}
