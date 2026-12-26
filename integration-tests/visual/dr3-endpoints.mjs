// Model endpoint profiles created through the page against the local fixture provider (never a real provider: built-in presets are
// only opened and cancelled). Leaves two discovered profiles for the routing editor and the screenshots.
import { join } from "node:path";
import { setWebviewSize, sleep } from "./harness.mjs";
import { goto, inPage, press, section } from "./nav.mjs";
import { capture, HEIGHT } from "./dr3-evidence.mjs";
import { assert, enter, escape, exists, focus, mainClass, pageDialog, pressText, q, textOf, typeInto, waitPage } from "./dr3-kit.mjs";
import { filesHolding } from "./dr3-files.mjs";
import { KEYS } from "./dr3-provider.mjs";

const NAV = (target) => `[data-key^="ui.endpoints.nav::${target}:"]`;
const profileRows = `[...document.querySelectorAll('[data-key^="ui.endpoints.nav::open:"]')].map((e) => e.getAttribute('data-key').split(':')[3])`;

async function endpointsTab(ed) {
  await goto(ed, "backends");
  assert(await section(ed, "endpoints"), "no Model endpoints tab");
}

/** Focuses a field, selects what it holds and types over it. */
async function fill(ed, selector, text) {
  assert(await focus(ed, selector), `no field ${selector}`);
  await inPage(ed, `(() => { document.querySelector(${q(selector)}).select?.(); return 1; })()`);
  await typeInto(ed, text);
  await sleep(200);
}

/** Chooses the protocol: a radio group or a select, whichever `provider-family` is. */
async function chooseFamily(ed, words) {
  const radios = await exists(ed, '[data-key="provider-family"] [role="radio"]');
  if (radios) assert(await pressText(ed, '[data-key="provider-family"] [role="radio"], [data-key="provider-family"] label', words), "no such protocol");
  else {
    assert(await press(ed, '[data-key="provider-family"]'), "no protocol control");
    assert(await pressText(ed, '[role="option"]', words), "no such protocol option");
  }
}

/** Custom gateway (name, URL, protocol, no key) and then a profile of it with `key`. */
async function addProfile(ed, evidence, meta, { gateway, url, family, profile, key }) {
  await endpointsTab(ed);
  assert(await press(ed, NAV("templates")), "no Manage providers action");
  assert(await press(ed, NAV("templates:new")), "no Add gateway action");
  await fill(ed, '[data-key="provider-name"], #provider-name', gateway);
  await fill(ed, '[data-key="provider-url"], #provider-url', url);
  await chooseFamily(ed, family);
  assert(await press(ed, '[data-key="provider-save"]', { wait: 1500 }), "no Save gateway");
  assert(await press(ed, '[data-key="provider-create-profile"]'), "no Create profile from the gateway");
  await fill(ed, '[data-key="endpoint-name"], #endpoint-name', profile);
  await fill(ed, '[data-key="endpoint-key"], #endpoint-key', key);
  await capture(ed, evidence, { ...meta, surface: "endpoint-create", state: `form-${profile}` }, 1440);
  assert(await press(ed, '[data-key="endpoint-create"]', { wait: 3000 }), "no Create button");
}

/** The offer after a key the provider refused: the words are kept as evidence, then it is dismissed (the key is edited from the profile). */
async function refusedKeyDialog(ed, evidence, meta) {
  await waitPage(ed, `/invalid fixture key/.test(document.querySelector('[role="dialog"], [role="alertdialog"]')?.innerText ?? '')`, 20_000, "the refused-key dialog");
  const words = await pageDialog(ed);
  evidence.check("a refused key offers edit and retry", /edit key|sửa khóa/i.test(words) && /retry|thử lại/i.test(words) ? [] : [words.slice(0, 200)], meta);
  await evidence.shot(ed, { ...meta, surface: "endpoint", state: "key-rejected-dialog", width: 1440 });
  await escape(ed);
}

/** The details of the profile named `label`, opened from the list. */
async function openProfile(ed, label) {
  await endpointsTab(ed);
  assert(await pressText(ed, '[data-key^="ui.endpoints.nav::open:"]', new RegExp(label)), `no profile ${label} in the list`);
  return inPage(ed, `document.querySelector('[data-key^="backends.endpoint.discover::"]')?.getAttribute('data-key').split(':')[2] ?? ''`);
}

export async function populateEndpoints(ed, evidence, meta, provider) {
  const step = async (name, run) => {
    try { await run(); console.log("ok", name); }
    catch (e) { await evidence.failed(ed, name, e); }
    evidence.save();
  };
  await setWebviewSize(ed, 1440, HEIGHT);

  await step("empty backends row offers a first profile", async () => {
    await goto(ed, "backends");
    await section(ed, "backends");
    evidence.check("add profile from the Model API row", (await exists(ed, NAV("from:model-api:create"))) ? [] : ["no create link on the unconfigured row"], meta);
  });

  await step("built-in preset needs a key and cancel leaves nothing", async () => {
    await endpointsTab(ed);
    const before = await inPage(ed, profileRows);
    assert(await press(ed, NAV("create")), "no Add profile");
    assert(await press(ed, '[data-key="provider:anthropic"]'), "no Anthropic preset");
    await fill(ed, '[data-key="endpoint-name"], #endpoint-name', "Never saved");
    const blocked = await inPage(ed, `(() => { const b = document.querySelector('[data-key="endpoint-create"]'); return !b || b.disabled || b.getAttribute('aria-disabled') === 'true'; })()`);
    evidence.check("no profile without a key", blocked ? [] : ["Create is enabled with an empty key"], meta);
    await press(ed, '[data-key="endpoint-cancel"]', { wait: 1200 });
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
    assert(await press(ed, `[data-key^="backends.endpoint.remove::${id}:"]`, { wait: 1500 }), "no Delete profile");
    const words = await pageDialog(ed);
    evidence.check("delete states the impact", /account|key|tài khoản|khóa/i.test(words) ? [] : [words.slice(0, 200)], meta);
    await capture(ed, evidence, { ...meta, surface: "endpoint", state: "delete-confirm" }, 1440);
    await escape(ed);
    await endpointsTab(ed);
    evidence.check("cancel keeps the profile", /Fixture OpenAI/.test(await textOf(ed, "main")) ? [] : ["the profile is gone"], meta);
  });

  await step("Model API row links to its profiles", async () => {
    await goto(ed, "backends");
    await section(ed, "backends");
    await capture(ed, evidence, { ...meta, surface: "backends", state: "configured" }, 1440);
    assert(await press(ed, NAV("from:model-api:list")), "no Model endpoints link on the row");
    evidence.check("row link opens the endpoints", (await mainClass(ed)).includes("page-backends") && /Fixture Anthropic/.test(await textOf(ed, "main")) ? [] : ["not on the endpoint list"], meta);
  });

  evidence.check("keys not in the gateway state", [KEYS.good, KEYS.other, KEYS.bad].flatMap((k) => filesHolding(join(ed.work, "state"), k).map((f) => `key in ${f.slice(ed.work.length)}`)), meta);
}
