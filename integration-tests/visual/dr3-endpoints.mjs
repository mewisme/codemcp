// Model endpoint profiles created through the page against the local fixture provider (never a real provider: built-in presets are
// only opened and cancelled). Leaves two discovered profiles for the routing editor and the screenshots.
import { join } from "node:path";
import { openTrigger, setWebviewSize, sleep } from "./harness.mjs";
import { goto, inPage, press, section } from "./nav.mjs";
import { capture, HEIGHT } from "./dr3-evidence.mjs";
import { dialogText, typeInto as typeForm, withForm } from "./dr5-kit.mjs";
import { assert, discardDraft, enter, escape, exists, focus, inForm, mainClass, pageDialog, pressForm, pressText, q, textOf, typeInto, waitForm, waitPage } from "./dr3-kit.mjs";
import { filesHolding } from "./dr3-files.mjs";
import { KEYS } from "./dr3-provider.mjs";

const NAV = (target) => `[data-key^="ui.endpoints.nav::${target}:"]`;
const profileRows = `[...document.querySelectorAll('[data-key^="ui.endpoints.nav::open:"]')].map((e) => e.getAttribute('data-key').split(':')[3])`;

async function endpointsTab(ed) {
  await goto(ed, "subagent");
  assert(await section(ed, "models"), "no Models & Providers section");
}

/** Focuses a field, selects what it holds and types over it. */
async function fill(ed, selector, text) {
  assert(await focus(ed, selector), `no field ${selector}`);
  await inPage(ed, `(() => { document.querySelector(${q(selector)}).select?.(); return 1; })()`);
  await typeInto(ed, text);
  await sleep(200);
}

/** Picks the option matching `words` in a select of the editor tab. */
async function choose(ed, selector, words) {
  assert(await withForm(ed, (p) => openTrigger(p, selector)), `no control ${selector}`);
  await sleep(400);
  assert(await inForm(ed, `(() => { const o = [...document.querySelectorAll('[role="option"]')].find((e) => new RegExp(${q(words.source)}, ${q(words.flags)}).test(e.textContent)); o?.click(); return !!o; })()`), `no option ${words}`);
  await sleep(300);
}

/** Custom gateway (name, URL, protocol, no key) in its tab, then a profile of it in another, the key asked in a masked dialog. */
async function addProfile(ed, evidence, meta, { gateway, url, family, profile, key }) {
  await endpointsTab(ed);
  assert(await press(ed, NAV("templates")), "no Manage providers action");
  assert(await press(ed, '[data-key^="models.template.add:"]'), "no Add gateway action");
  await waitForm(ed, '[data-key="gateway:label"]');
  await typeForm(ed, '[data-key="gateway:label"]', gateway);
  await typeForm(ed, '[data-key="gateway:baseUrl"]', url);
  await choose(ed, '[data-key="gateway:family"]', family);
  assert(await pressForm(ed, '[data-key="editor:submit"]', { wait: 1500 }), "no Save gateway");
  assert(await press(ed, '[data-key^="models.endpoint.addFrom:"]'), "no Create profile from the gateway");
  await waitForm(ed, '[data-key="profile:name"]');
  await typeForm(ed, '[data-key="profile:name"]', profile);
  await evidence.shot(ed, { ...meta, surface: "endpoint-create", state: `form-${profile}`, width: 1440 });
  assert(await pressForm(ed, '[data-key="editor:submit"]'), "no Create button");
  // A gateway of one's own may need no key, so the form asks first; the first choice is to enter one.
  await waitForm(ed, '[role="dialog"] [role="radio"]');
  await inForm(ed, `(() => { const d = document.querySelector('[role="dialog"]'); d.querySelector('[role="radio"]').click(); setTimeout(() => [...d.querySelectorAll("button:not([role])")].at(-1).click(), 200); return true; })()`);
  await waitForm(ed, '[role="dialog"] input[type="password"]');
  await typeForm(ed, '[role="dialog"] input', key);
  await enter(ed);
  await sleep(3000);
}

/** The offer after a key the provider refused: the words are kept as evidence, then it is dismissed (the key is edited from the profile). */
async function refusedKeyDialog(ed, evidence, meta) {
  let words = "";
  for (let i = 0; i < 80 && !/invalid fixture key/.test(words); i++) { await sleep(250); words = (await dialogText(ed).catch(() => "")) ?? ""; }
  assert(/invalid fixture key/.test(words), "no refused-key dialog");
  evidence.check("a refused key offers edit and retry", /edit key|sửa khóa/i.test(words) && /retry|thử lại/i.test(words) ? [] : [words.slice(0, 200)], meta);
  await evidence.shot(ed, { ...meta, surface: "endpoint", state: "key-rejected-dialog", width: 1440 });
  await escape(ed);
}

/** The details of the profile named `label`, opened from the list. */
async function openProfile(ed, label) {
  await endpointsTab(ed);
  assert(await pressText(ed, '[data-key^="ui.endpoints.nav::open:"]', new RegExp(label)), `no profile ${label} in the list`);
  return inPage(ed, `document.querySelector('[data-key^="models.endpoint.discover::"]')?.getAttribute('data-key').split(':')[2] ?? ''`);
}

export async function populateEndpoints(ed, evidence, meta, provider) {
  const step = async (name, run) => {
    try { await run(); console.log("ok", name); }
    catch (e) { await evidence.failed(ed, name, e); }
    evidence.save();
  };
  await setWebviewSize(ed, 1440, HEIGHT);

  await step("without an endpoint the page asks for one", async () => {
    await goto(ed, "subagent");
    await section(ed, "runs");
    evidence.check("Runs offers to add an endpoint", (await exists(ed, '[data-key^="models.endpoint.add:"]')) ? [] : ["no Add model endpoint action"], meta);
    evidence.check("Runs lists no run", (await exists(ed, '[data-key^="ui.subagent.run:"]')) ? ["a run is listed"] : [], meta);
  });

  await step("built-in preset needs a key and cancel leaves nothing", async () => {
    await endpointsTab(ed);
    const before = await inPage(ed, profileRows);
    assert(await press(ed, '[data-key^="models.endpoint.add:"]'), "no Add profile");
    await waitForm(ed, '[data-key="profile:name"]');
    await choose(ed, '[data-key="profile:provider"]', /anthropic/i);
    await typeForm(ed, '[data-key="profile:name"]', "Never saved");
    assert(await pressForm(ed, '[data-key="editor:submit"]'), "no Create button");
    await waitForm(ed, '[role="dialog"] input[type="password"]');
    assert(await pressForm(ed, '[role="dialog"] input'), "no key box");
    await enter(ed);
    await sleep(500);
    evidence.check("no profile without a key", (await inForm(ed, `!!document.querySelector('[role="dialog"] input')`)) ? [] : ["an empty key was accepted"], meta);
    await escape(ed);
    await discardDraft(ed);
    await endpointsTab(ed);
    evidence.check("cancel leaves no profile", (await inPage(ed, profileRows)).join() === before.join() ? [] : ["a profile appeared"], meta);
  });

  await step("anthropic-family profile is discovered with its effort levels", async () => {
    await addProfile(ed, evidence, meta, { gateway: "Fixture gateway", url: provider.anthropicBase, family: /anthropic/i, profile: "Fixture Anthropic", key: KEYS.good });
    await openProfile(ed, "Fixture Anthropic");
    await waitPage(ed, `/fixture-model-a|Fixture Model A/.test(document.querySelector('main').innerText)`, 20_000, "discovered models");
    await capture(ed, evidence, { ...meta, surface: "endpoint", state: "discovered" }, 640);
    await capture(ed, evidence, { ...meta, surface: "endpoint", state: "discovered" }, 1440);
  });

  await step("rejected key can be replaced in place", async () => {
    await addProfile(ed, evidence, meta, { gateway: "Fixture OpenAI gateway", url: provider.openaiBase, family: /chat completions/i, profile: "Fixture OpenAI", key: KEYS.bad });
    await refusedKeyDialog(ed, evidence, meta);
    await sleep(1500);
    const id = await openProfile(ed, "Fixture OpenAI");
    assert(id, "no profile id");
    await capture(ed, evidence, { ...meta, surface: "endpoint", state: "key-rejected" }, 1440);
    // The account's commands are in its row's Actions menu.
    assert(await pressText(ed, 'main button[aria-label^="Actions for"], main button[aria-label^="Thao tác"]', /./), "no Actions menu on the account row");
    assert(await pressText(ed, '[role="menuitem"]', /replace key|thay khóa|đổi khóa/i), "no Replace key");
    assert(await pageDialog(ed), "replacing the key opened no dialog");
    await fill(ed, '[role="dialog"] input', KEYS.other);
    await focus(ed, '[role="dialog"] input');
    await enter(ed);
    if (await pageDialog(ed)) assert(await pressText(ed, '[role="dialog"] button', /save|replace|set|lưu|thay/i), "no confirm in the key dialog");
    await waitPage(ed, `/fixture-gpt-01/.test(document.querySelector('main').innerText)`, 20_000, "models after the new key");
    evidence.check("the provider saw keyed requests", provider.seen.some((r) => r.path.startsWith("/openai/") && r.keyed) ? [] : ["no keyed model request"], meta);
  });

  await step("delete shows the impact and cancel keeps the profile", async () => {
    await endpointsTab(ed);
    const id = await openProfile(ed, "Fixture OpenAI");
    assert(await press(ed, `[data-key^="models.endpoint.remove::${id}:"]`, { wait: 1500 }), "no Delete profile");
    const words = await pageDialog(ed);
    evidence.check("delete states the impact", /account|key|tài khoản|khóa/i.test(words) ? [] : [words.slice(0, 200)], meta);
    await capture(ed, evidence, { ...meta, surface: "endpoint", state: "delete-confirm" }, 1440);
    await escape(ed);
    await endpointsTab(ed);
    evidence.check("cancel keeps the profile", /Fixture OpenAI/.test(await textOf(ed, "main")) ? [] : ["the profile is gone"], meta);
  });

  await step("Models & Providers links to Routing & Limits", async () => {
    await endpointsTab(ed);
    await capture(ed, evidence, { ...meta, surface: "subagent", state: "models-configured" }, 1440);
    assert(await press(ed, NAV("routing")), "no Configure routing link");
    evidence.check("the link opens the routing section", (await mainClass(ed)).includes("page-subagent") && (await exists(ed, '[data-key^="ui.editor.routing::coding:"]')) ? [] : ["not on the routing section"], meta);
  });

  evidence.check("keys not in the gateway state", [KEYS.good, KEYS.other, KEYS.bad].flatMap((k) => filesHolding(join(ed.work, "state"), k).map((f) => `key in ${f.slice(ed.work.length)}`)), meta);
}
