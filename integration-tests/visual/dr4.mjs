// Design Review 04 in a real VS Code window: 640/1440 screenshots, shared-row/card geometry at the width transitions, the sidebar at
// its own widths, the activity panel, the Named token dialog, What's New "done"/Undo and the status bar glyph. Behaviours DR4 keeps
// are driven by the DR3 flows. Baseline pictures are the DR3 set (.local/ui-review/20261225-170555-dr3); nothing here redoes them.
// Run against an integrated build (`pnpm build`), never while one is in progress. Uses a throw-away profile and state directory.
//
// One process is one isolated window (own user data, extensions, state directory, fixture workspace, ports; give each its own
// --out). dr4-parallel.mjs starts several. Nothing is launched when --only matches nothing.
//
// usage: node integration-tests/visual/dr4.mjs --out <dir> [--version 1.151.1] [--locales en,vi] [--themes dark,light,hc,hcLight]
//        [--passes shots,checks,sidebar,overlays,statusbar,flows] [--widths 640,1440] [--at 639,640,859,860,1439,1440,1441]
//        [--only <regex on "surface/state", e.g. "connections/(local|quick)|settings|authentication/token-editor">]
import { join } from "node:path";
import { close, launch, openActivity, pageSession, rectOf, root, runCommand, screenshot, setFixture, setSidebarWidth, setTheme, setWebviewSize, sleep, vscodeExePath, waitFor } from "./harness.mjs";
import { rich, richKernels, richPending, rtBase } from "./fixtures.mjs";
import { goto, inPage, press, section } from "./nav.mjs";
import { capture, createEvidence, HEIGHT, setPageWidth } from "./dr3-evidence.mjs";
import { visitSurface } from "./dr3-surfaces.mjs";
import { CONTAINMENT, POPUPS, SPLIT } from "./checks.mjs";
import { codeMode, confirmDialog, findPage, routing, tokens } from "./dr3-flows.mjs";
import { populateEndpoints } from "./dr3-endpoints.mjs";
import { startProvider } from "./dr3-provider.mjs";
import { byText, escape, exists, focused, waitPage } from "./dr3-kit.mjs";
import { ACTIVITY, AXIS, CLIPPING, FILL, HELP, ROWS, SIDEBAR, WRAP } from "./dr4-checks.mjs";

const arg = (flag, dflt) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const VERSION = arg("--version", "1.151.1");
const LOCALES = arg("--locales", "en,vi").split(",");
const THEMES = arg("--themes", "dark,light,hc,hcLight").split(",");
const PASSES = arg("--passes", "shots,checks,sidebar,overlays,statusbar").split(",");
const SHOT_WIDTHS = arg("--widths", "640,1440").split(",").map(Number);
const BOUNDARY = arg("--at", "639,640,859,860,1439,1440,1441").split(",").map(Number);
const ONLY = arg("--only") ? new RegExp(arg("--only")) : undefined;
const wanted = (surface, state = "populated") => !ONLY || ONLY.test(`${surface}/${state}`);

/** Every Control Center route; `tabs` visits each section, `select` opens the first row's details. */
const SURFACES = [
  ...["overview", "operations", "agents", "managed", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory", "runtimes", "diagnostics", "settings", "whatsNew", "about"].map((route) => ({ surface: route, route })),
  // Connections draws its sections as filter buttons; its overview rows lead to them.
  { surface: "connections", route: "connections", filters: ["overview", "openai", "named", "quick", "local"] },
  { surface: "authentication", route: "authentication", tabs: true, states: ["methods", "tokens", "requests", "clients", "ids", "configuration", "diagnostics"] },
  { surface: "backends", route: "backends", tabs: true, states: ["backends", "routing", "endpoints", "settings"] },
  { surface: "browser", route: "browser", tabs: true, states: ["overview", "profiles", "sessions", "settings"] },
  { surface: "telegram", route: "telegram", tabs: true, states: ["overview", "pairing", "accounts", "features", "notifications", "activity"] },
  { surface: "permissions", route: "permissions", select: true },
  { surface: "plans", route: "plans", select: true, tabs: true, states: ["draft", "ledger", "history", "implement"] },
  // The Bearer create form is a state of the tokens tab.
  { surface: "authentication", route: "authentication", states: ["token-editor"], editor: true },
].filter((s) => (s.states ?? s.filters ?? ["populated"]).some((state) => wanted(s.surface, state)));
const SIDEBAR_WIDTHS = [310, 480, 520, 700];
const RUN = {
  pages: (PASSES.includes("shots") || PASSES.includes("checks")) && SURFACES.length > 0,
  sidebar: PASSES.includes("sidebar") && wanted("sidebar"),
  activity: PASSES.includes("overlays") && wanted("activity-panel", "open"),
  overlays: PASSES.includes("overlays") && ["connections/named-token-dialog", "authentication/methods", "whatsNew/done-undo"].some((id) => wanted(...id.split("/"))),
  statusbar: PASSES.includes("statusbar") && wanted("status-bar", "healthy"),
  flows: PASSES.includes("flows"),
};
if (!Object.values(RUN).some(Boolean)) throw new Error(`nothing to do for --only ${arg("--only")} --passes ${PASSES}`);
const base = { ...rich, runtimes: { ...rtBase, kernels: richKernels, pending: richPending } };
delete base.trace;

const evidence = createEvidence(OUT, "DR4 evidence");
// The fixture provider and its endpoints exist only for the pages that show them.
const needsEndpoints = RUN.flows || SURFACES.some((s) => s.surface === "backends");
const provider = needsEndpoints ? await startProvider() : undefined;

const connTab = (id) => `main [data-key="ui.connections.tab:${id}"], main [data-key^="ui.connections.tab::${id}:"]`;

/** visitSurface, plus filter-button sections and the token editor; only the wanted states call `on`. */
async function visit(ed, s, on) {
  const only = async (state) => { if (wanted(s.surface, state)) await on(state); };
  if (s.editor) {
    await goto(ed, s.route);
    await press(ed, '[data-key="ui.auth.tab:tokens"]');
    if (!(await press(ed, 'main [data-key^="ui.tokens.new:"]'))) throw new Error("no Create token button");
    await only("token-editor");
    await setWebviewSize(ed, 1440, HEIGHT);
    await press(ed, '[data-key="tokenEditor:cancel"]');
    return;
  }
  if (!s.filters) return visitSurface(ed, s, only);
  await goto(ed, s.route);
  // The page remembers its section: visit the wanted ones and end on the first.
  for (const id of s.filters.filter((x) => wanted(s.surface, x))) {
    await setWebviewSize(ed, 1440, HEIGHT);
    await press(ed, connTab(id));
    await on(id);
  }
  await setWebviewSize(ed, 1440, HEIGHT);
  await press(ed, connTab(s.filters[0]));
}

const inSidebar = async (ed, expr) => {
  const p = await pageSession(ed, undefined, "!!document.querySelector('.sb')");
  if (!p) throw new Error("no sidebar view");
  try { return await p.eval(expr); } finally { p.close(); }
};

async function layout(ed, at) {
  for (const [check, probe] of [["fill", FILL], ["row alignment", ROWS], ["page axis", AXIS], ["help and switches", HELP], ["premature wrap", WRAP], ["clipping", CLIPPING]]) evidence.check(check, await inPage(ed, probe), at);
}

async function shots(ed, meta) {
  for (const s of SURFACES) {
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await visit(ed, s, async (state) => {
        const at = { ...meta, surface: s.surface, state };
        for (const width of SHOT_WIDTHS) {
          await capture(ed, evidence, at, width);
          await layout(ed, { ...at, width });
        }
        await setWebviewSize(ed, 1440, HEIGHT);
      });
    } catch (e) { evidence.fail(`shots ${s.surface} ${meta.locale} ${meta.theme}`, e); }
    evidence.save();
  }
}

async function boundaries(ed, meta) {
  for (const s of SURFACES) {
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await visit(ed, s, async (state) => {
        for (const width of BOUNDARY) {
          await setPageWidth(ed, width);
          await sleep(200);
          const at = { ...meta, surface: s.surface, state, width };
          evidence.check("scroll containment", await inPage(ed, CONTAINMENT), at);
          await layout(ed, at);
          if (s.select) {
            const problems = (await inPage(ed, SPLIT)).problems;
            evidence.check("split threshold", problems, at);
          }
          // A picture of what failed at a width no standard shot covers.
          if (evidence.index.checks.some((c) => !c.ok && c.surface === at.surface && c.state === at.state && c.width === width && c.locale === at.locale && c.theme === at.theme)) await evidence.shot(ed, { ...at, segment: "fail" });
        }
        await setWebviewSize(ed, 1440, HEIGHT);
      });
    } catch (e) { evidence.fail(`boundaries ${s.surface} ${meta.locale}`, e); }
    evidence.save();
  }
}

async function sidebar(ed, meta, shootAll) {
  try {
    for (const width of SIDEBAR_WIDTHS) {
      const got = await setSidebarWidth(ed, width);
      const at = { ...meta, surface: "sidebar", state: "populated", width };
      evidence.check("sidebar width reached", Math.abs(got - width) <= 6 ? [] : [`asked ${width}, got ${Math.round(got)}`], at);
      await sleep(400);
      evidence.check("sidebar layout", await inSidebar(ed, SIDEBAR), at);
      evidence.check("sidebar clipping", await inSidebar(ed, CLIPPING), at);
      if (shootAll || width === 310 || width === 700) await evidence.shot(ed, at, await rectOf(ed, ".monaco-workbench .part.sidebar"));
    }
  } catch (e) { await evidence.failed(ed, `sidebar ${meta.locale} ${meta.theme}`, e); }
  await setSidebarWidth(ed, 300).catch(() => undefined);
  evidence.save();
}

async function activityPanel(ed, meta) {
  const trigger = '[data-key="chip:gateway"]';
  // 660: a 640px page plus the vertical scrollbar of a short viewport.
  for (const [width, height] of [[1440, HEIGHT], [660, 480]]) {
    const at = { ...meta, surface: "activity-panel", state: height < HEIGHT ? "open-short" : "open", width };
    try {
      await setWebviewSize(ed, width, height);
      await goto(ed, "operations");
      // The header measures a hidden copy of the chip: press the one on screen.
      const shownTrigger = `[data-qa="chip"]`;
      const mark = () => inPage(ed, `(() => { const e = [...document.querySelectorAll('${trigger}')].find((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && r.right <= innerWidth && getComputedStyle(x).visibility !== 'hidden'; }); e?.setAttribute('data-qa', 'chip'); return !!e; })()`);
      await mark();
      await press(ed, shownTrigger);
      await waitPage(ed, `!!document.querySelector('.cc-activity')`, 6000, "the activity panel");
      evidence.check("activity panel", await inPage(ed, ACTIVITY), at);
      evidence.check("popup collision", (await inPage(ed, POPUPS)).problems, at);
      await evidence.shot(ed, at);
      await escape(ed);
      evidence.check("activity Escape", !(await exists(ed, ".cc-activity")) && (await focused(ed)) === "chip:gateway" ? [] : [`open or focus on ${await focused(ed)}`], at);
      await mark();
      await press(ed, shownTrigger);
      await press(ed, "#page-title");
      evidence.check("activity outside click", (await exists(ed, ".cc-activity")) ? ["still open"] : [], at);
    } catch (e) { await evidence.failed(ed, `activity ${meta.locale} ${meta.theme} ${width}`, e); }
    evidence.save();
  }
  await setWebviewSize(ed, 1440, HEIGHT);
}

/** The Named token dialog (blank, masked, cancellable), the auth method switches and What's New done/Undo. */
async function overlays(ed, meta) {
  const at = { ...meta, surface: "connections", state: "named-token-dialog", width: 1440 };
  if (wanted("connections", at.state)) try {
    await setWebviewSize(ed, 1440, HEIGHT);
    await goto(ed, "connections");
    await press(ed, connTab("named"));
    const opener = '[data-key^="cloudflare.setNamedToken:"]';
    if (!(await exists(ed, opener))) evidence.fail(`named token dialog ${meta.locale}`, "no Set/Update token button on the Named tab");
    else {
      await press(ed, opener);
      await waitPage(ed, `!!document.querySelector('[role="dialog"] input, [role="alertdialog"] input')`, 6000, "the token dialog");
      evidence.check("token field blank and masked", await inPage(ed, `(() => { const i = document.querySelector('[role="dialog"] input, [role="alertdialog"] input'); return [...(i.type === 'password' ? [] : ['type ' + i.type]), ...(i.value === '' ? [] : ['prefilled'])]; })()`), at);
      evidence.check("popup collision", (await inPage(ed, POPUPS)).problems, at);
      await evidence.shot(ed, at);
      await escape(ed);
      evidence.check("Escape closes the token dialog", (await exists(ed, '[role="dialog"], [role="alertdialog"]')) ? ["still open"] : [], at);
    }
    await press(ed, connTab("overview"));
  } catch (e) { await evidence.failed(ed, `named token dialog ${meta.locale}`, e); }
  if (wanted("authentication", "methods")) try {
    await goto(ed, "authentication");
    await section(ed, "methods");
    const controls = await inPage(ed, `({ switches: document.querySelectorAll('main [role="switch"]').length, radios: document.querySelectorAll('main [role="radio"]').length })`);
    evidence.check("independent auth switches", controls.switches >= 3 ? [] : [`${controls.switches} switches, ${controls.radios} radios`], { ...meta, surface: "authentication", state: "methods" });
  } catch (e) { await evidence.failed(ed, `auth methods ${meta.locale}`, e); }
  const release = { ...meta, surface: "whatsNew", state: "done-undo", width: 1440 };
  if (wanted("whatsNew", release.state)) try {
    await goto(ed, "whatsNew");
    const done = await inPage(ed, `document.querySelector('main [data-key^="release.done:"]')?.getAttribute('data-key') ?? ''`);
    if (!done) evidence.skip(`whatsNew ${meta.locale}`, "no open release action in this profile");
    else {
      await press(ed, `[data-key="${done}"]`, { wait: 1500 });
      evidence.check("done moves the item", (await exists(ed, `[data-key="${done}"]`)) ? ["the item still offers Mark done"] : [], release);
      const undo = await byText(ed, "main button, [data-sonner-toast] button", /^(undo|hoàn tác)/i);
      evidence.check("done offers Undo", undo ? [] : ["no Undo control"], release);
      await evidence.shot(ed, release);
      if (undo) {
        await press(ed, undo, { wait: 1500 });
        evidence.check("undo restores the item", (await exists(ed, `[data-key="${done}"]`)) ? [] : ["not restored"], release);
      }
    }
  } catch (e) { await evidence.failed(ed, `whatsNew ${meta.locale}`, e); }
  evidence.save();
}

/** The healthy status bar item carries the CodeMCP glyph, not the plug; one crop per theme. */
async function statusBar(ed, meta) {
  const at = { ...meta, surface: "status-bar", state: "healthy", width: 1850 };
  try {
    const item = await waitFor(ed, `(() => { const e = [...document.querySelectorAll('.part.statusbar .statusbar-item')].find((x) => /codemcp/i.test(x.textContent + (x.getAttribute('aria-label') ?? ''))); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x - 4, y: r.y, width: r.width + 8, height: r.height, icons: [...e.querySelectorAll('.codicon')].map((i) => i.className) }; })()`, 10000, "the CodeMCP status bar item");
    evidence.check("status bar glyph", item.icons.some((c) => /codicon-codemcp/.test(c)) ? [] : [`icons: ${item.icons.join(" | ") || "none"}`], at);
    await screenshot(ed, join(OUT, "screens", "status-bar", `status-bar__${meta.locale}__${meta.theme}.png`), { x: item.x, y: item.y, width: item.width, height: item.height });
  } catch (e) { await evidence.failed(ed, `status bar ${meta.locale} ${meta.theme}`, e); }
  evidence.save();
}

try {
  for (const locale of LOCALES) {
    const ed = await launch({ vscodeExe: vscodeExePath(VERSION), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1850, height: 1000, theme: "dark", settings: { "codemcp.language": locale } });
    console.log("window", JSON.stringify({ locale, work: ed.work, debugPort: ed.port }));
    try {
      await sleep(5000);
      await openActivity(ed, "CodeMCP");
      await setSidebarWidth(ed, 300);
      await runCommand(ed, "CodeMCP: Activate Here");
      await sleep(2500);
      await runCommand(ed, "CodeMCP: Open Control Center");
      await sleep(2500);
      const dark = { locale, theme: "dark" };
      // Real state first (flows, release persistence, status bar); fixture lists come after, for layout and pictures.
      if (RUN.overlays) await overlays(ed, dark);
      if (RUN.flows && locale === "en") {
        await populateEndpoints(ed, evidence, dark, provider);
        for (const flow of [routing, tokens, codeMode, confirmDialog, findPage]) await flow(ed, evidence, dark);
      } else if (needsEndpoints) await populateEndpoints(ed, evidence, dark, provider);
      await setFixture(ed, base);
      for (const theme of THEMES) {
        const meta = { locale, theme };
        await setTheme(ed, theme);
        if (PASSES.includes("shots")) await shots(ed, meta);
        if (PASSES.includes("checks")) await boundaries(ed, meta);
        if (RUN.sidebar) await sidebar(ed, meta, locale === "en" && theme === "dark");
        if (RUN.activity) await activityPanel(ed, meta);
        if (RUN.statusbar) await statusBar(ed, meta);
      }
    } catch (e) { evidence.fail(`locale ${locale}`, e); }
    finally { await close(ed); evidence.save(); }
  }
} finally {
  await provider?.close();
  evidence.save();
}
const failed = evidence.index.checks.filter((c) => !c.ok).length;
console.log(`${evidence.index.images.length} images, ${failed} failed checks, ${evidence.index.failures.length} failures, index in ${OUT}`);
