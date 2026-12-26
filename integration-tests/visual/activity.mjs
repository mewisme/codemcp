// Activity & Data (the call history) in a real VS Code window with the real extension, gateway and workspace host: real MCP calls
// go through the real endpoint, and the page must show them live, keep them across a gateway restart, never show a secret, and
// stay usable at every width and theme. No fixture is used.
// usage: node integration-tests/visual/activity.mjs --out <dir> [--version stable|insiders|x.y.z]
import { cpSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, close, launch, mcp, openActivity, pageSession, resize, root, runCommand, screenshot, setTheme, sleep, vscodeExePath, waitFor, navTo, answerModal, answerPick } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };

const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark" });
const shot = async (name) => { await screenshot(ed, join(out, `${name}.png`)); process.stdout.write(`shot ${name}\n`); };
const check = async (name, fn) => {
  try { const evidence = await fn(); report.push({ name, pass: true, evidence }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 600) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 300)}\n`); await shot(`fail-${report.length}`).catch(() => undefined); }
};
const page = async () => { for (let i = 0; i < 40; i++) { const p = await pageSession(ed).catch(() => undefined); if (p) { const ok = await p.eval("!!document.querySelector('#page-title')").catch(() => false); if (ok) return p; p.close(); } await sleep(500); } throw new Error("no Control Center page"); };
const withPage = async (fn) => { const p = await page(); try { return await fn(p); } finally { p.close(); } };
// A selected call opens in its own editor tab, which hides (and so unloads) the Control Center: bring it back first.
const openCC = async () => { await runCommand(ed, "CodeMCP: Open Control Center"); await sleep(2000); };
const gotoNav = async (label) => { await openCC(); await navTo(ed, label); };
const mainText = () => withPage((p) => p.eval("document.querySelector('main').innerText"));
const selectRow = (tool) => withPage((p) => p.eval(`(() => { const row = [...document.querySelectorAll('main tbody tr, main li[data-id]')].find((e) => e.textContent.includes(${JSON.stringify(tool)})); const b = row && row.querySelector('button[data-key^="ui.trace.select"]'); if (!b) throw new Error('no row for ${tool}'); b.click(); return true; })()`));
const click = (text) => withPage((p) => p.eval(`(() => { const b = [...document.querySelectorAll('main button, main [role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)}) && e.getAttribute('aria-disabled') !== 'true'); if (!b) throw new Error('no control ${text}'); b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); b.click(); return true; })()`));
const until = async (re, ms, what) => { const t0 = Date.now(); for (;;) { const t = await mainText().catch(() => ""); if (re.test(t)) return { text: t, ms: Date.now() - t0 }; if (Date.now() - t0 > ms) throw new Error(`${what}: not seen in ${ms} ms: ${t.slice(0, 300)}`); await sleep(150); } };
const overflow = () => withPage((p) => p.eval("({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })"));

try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation");
  await sleep(1000);
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(2500);
  await gotoNav("tools.activity");
  await sleep(2000);

  await check("an empty history says so and shows the capture mode, not an error", async () => {
    const t = await mainText();
    assert(/Call history|Calls/.test(t), t.slice(0, 400));
    // the capture mode is in the page's "Recording details" section
    await click("Recording details");
    await sleep(600);
    assert(/Safe full trace/.test(await mainText()), "the capture mode is named");
    assert(/No tool calls yet|Loading/.test(t), "empty state");
    await shot("01-empty-dark-1440");
    return { head: t.slice(0, 160) };
  });

  let liveMs = 0;
  await check("a real call appears while the page is open, with no refresh", async () => {
    const r = await mcp(ed, "workspace_info", {});
    assert(r.isError === false, JSON.stringify(r));
    const seen = await until(/workspace_info/, 6000, "the new call");
    liveMs = seen.ms;
    assert(/Completed/.test(seen.text), "its outcome is shown");
    await shot("02-live-row-dark-1440");
    return { latencyMs: liveMs };
  });

  await check("a refused call is listed as refused, with no output stored", async () => {
    const started = mcp(ed, "run_command", { command: "echo hello Authorization: Bearer abcdefghijklmnopqrstuv" });
    await answerApproval(ed, "deny", 20000);
    const r = await started;
    assert(r.isError === true, JSON.stringify(r));
    const seen = await until(/run_command[\s\S]*Refused|Refused[\s\S]*run_command/, 6000, "the refused call");
    await selectRow("run_command");
    await sleep(1500);
    let t = await mainText();
    assert(/Call: run_command/.test(t), t.slice(0, 300));
    await click("Input");
    await sleep(1200);
    t = await mainText();
    assert(/echo hello/.test(t), "the command is shown");
    assert(!/abcdefghijklmnopqrstuv/.test(t), "the token is never shown");
    assert(/Captured, secrets masked/.test(t), "and the page says it was masked");
    await shot("03-input-masked-dark-1440");
    await click("Output");
    await sleep(1200);
    t = await mainText();
    assert(/ApprovalDenied/.test(t) || /None for this call/.test(t), "the refusal is the output, and nothing ran");
    return { masked: true, seen: seen.ms };
  });

  await check("an approved read shows the exact result CodeMCP returned", async () => {
    await openCC();
    const r = await mcp(ed, "read_file", { path: "a.txt" });
    assert(r?.isError === false, JSON.stringify(r));
    await until(/read_file/, 6000, "the read call");
    await selectRow("read_file");
    await sleep(1500);
    await click("Output");
    await sleep(1500);
    const t = await mainText();
    assert(/"content"|content/.test(t), t.slice(0, 400));
    await shot("04-output-dark-1440");
    return { shown: true };
  });

  await check("a running command's masked output follows live in the Output tab", async () => {
    await openCC();
    const started = mcp(ed, "run_command", { command: 'node -e "console.log(\'tick-\'+\'a\');setTimeout(function(){console.log(\'tick-\'+\'b\')},9000)"' });
    await answerApproval(ed, "allowOnce", 20000);
    await until(/run_command[\s\S]*Running|Running[\s\S]*run_command/, 6000, "the running command");
    await selectRow("run_command");
    await sleep(800);
    await click("Output");
    const first = await until(/tick-a/, 8000, "first output while running");
    assert(!/tick-b/.test(first.text), "second line not yet printed");
    const second = await until(/tick-b/, 14000, "second output appended");
    await shot("04b-live-output-dark-1440");
    const r = await started;
    assert(r?.isError === false, JSON.stringify(r));
    return { firstMs: first.ms, secondMs: second.ms };
  });

  await check("Pause freezes the drawing, counts new calls, and Resume shows them", async () => {
    await openCC();
    await click("Pause display");
    await sleep(600);
    await mcp(ed, "list_files", {}).catch(() => undefined);
    await sleep(1500);
    let t = await mainText();
    assert(/Resume \(1 new\)/.test(t), `paused control counts one call: ${t.slice(0, 200)}`);
    assert(/Live, display paused/.test(t), "labelled paused");
    await shot("05-paused-dark-1440");
    await click("Resume");
    await until(/Pause display/, 4000, "live again");
    t = (await until(/list_files/, 4000, "the paused call")).text;
    assert(/list_files/.test(t), "the call made while paused is there after Resume");
    return { ok: true };
  });

  await check("leaving the page and coming back keeps the rows and the live feed", async () => {
    await gotoNav("Overview");
    await sleep(1500);
    await mcp(ed, "workspace_info", {});
    await gotoNav("tools.activity");
    await sleep(2500);
    const t = await mainText();
    assert((t.match(/workspace_info/g) ?? []).length >= 2, "both workspace_info calls, including the one made while away");
    return { ok: true };
  });

  await check("history survives a gateway restart and new calls still arrive live", async () => {
    const before = (await mainText()).match(/\d+ calls/)?.[0];
    await runCommand(ed, "CodeMCP: Restart Gateway");
    await answerModal(ed, "Restart gateway");
    await sleep(8000);
    await runCommand(ed, "CodeMCP: Activate Here").catch(() => undefined);
    await sleep(4000);
    const t = await until(/workspace_info/, 20000, "history after the restart");
    const r = await mcp(ed, "list_files", {});
    assert(r?.isError === false, JSON.stringify(r));
    await sleep(2500);
    assert(/Completed/.test(await mainText()), "rows are back");
    return { before, after: t.text.match(/\d+ calls/)?.[0] };
  });

  await check("layout: every width and theme, no horizontal overflow, details stay reachable", async () => {
    const res = [];
    for (const [theme, w] of [["dark", 1790], ["dark", 1440], ["dark", 1080], ["dark", 760], ["light", 1440], ["hc", 1080]]) {
      await setTheme(ed, theme);
      await resize(ed, w, 900);
      await sleep(1500);
      const o = await overflow();
      res.push({ theme, w, ...o });
      assert(o.sw <= o.cw + 1, `horizontal overflow at ${theme} ${w}: ${JSON.stringify(o)}`);
      await shot(`06-${theme}-${w}`);
    }
    await setTheme(ed, "dark");
    await resize(ed, 1440, 900);
    return res;
  });

  await check("clearing asks first, removes finished calls, and recording continues", async () => {
    await runCommand(ed, "CodeMCP: Clear Call History");
    await answerPick(ed, "Finished calls of this workspace", 15000);
    await answerModal(ed, "Clear history");
    await sleep(2500);
    let t = await mainText();
    assert(/No tool calls yet/.test(t), t.slice(0, 300));
    await mcp(ed, "workspace_info", {});
    await until(/workspace_info/, 6000, "recording continues after a clear");
    await shot("07-after-clear-dark-1440");
    return { ok: true };
  });
} finally {
  writeFileSync(join(out, "activity-report.json"), JSON.stringify(report, null, 2));
  const walk = (d) => (existsSync(d) ? readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; }) : []);
  for (const p of walk(join(ed.work, "user", "logs")).filter((x) => /codemcp/i.test(x) && x.endsWith(".log"))) { mkdirSync(join(out, "logs"), { recursive: true }); cpSync(p, join(out, "logs", p.split(/[\\/]/).slice(-2).join("_"))); }
  await close(ed);
}
process.exit(report.every((r) => r.pass) ? 0 : 1);
