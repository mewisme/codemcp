// `execute` through the whole product in a real VS Code window: an MCP client calls the real gateway endpoint, the window shows the
// approval page with the exact code, the real workspace host runs it in a REAL Python kernel (and, when the Asset Manager could
// provision it from the official release, a real Bun kernel), a nested tool.write_file asks for its own approval, Operations and
// Runtimes & Assets show the kernels truthfully, and releasing the workspace leaves no kernel process behind.
// usage: node integration-tests/visual/eval.mjs --out <dir> [--version 1.149.1|stable|insiders] [--no-bun]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approvalPage, close, evaluate, key, launch, mcp, openActivity, pageSession, promptSurfaces, root, runCommand, screenshot, sleep, vscodeExePath, waitFor, navTo, answerApproval, answerPageDialog, answerPick } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
const wantBun = !process.argv.includes("--no-bun");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
const errCode = (r) => r?.structuredContent?.error?.code;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const goneWithin = async (pid, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (!alive(pid)) return true; await sleep(250); } return !alive(pid); };

const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark" });
const shot = (name) => screenshot(ed, join(out, `${name}.png`));
const check = async (name, fn) => {
  try { report.push({ name, pass: true, evidence: await fn() }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 600) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 400)}\n`); await shot(`fail-${report.length}`).catch(() => undefined); }
};
const skip = (name, why) => { report.push({ name, skipped: true, evidence: why }); process.stdout.write(`SKIP ${name}: ${why}\n`); };

/** Starts a call without awaiting it; `box.done` is set when it settled. */
const call = (name, args) => { const box = { done: undefined }; const p = mcp(ed, name, args).then((r) => { box.done = r; return r; }); return { p, box }; };
const settle = (p, ms = 30000) => Promise.race([p, sleep(ms).then(() => undefined)]);
/** The approval page whose text matches `re` (a nested call's page replaces the eval's once that is answered). */
async function pageMatching(re, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const wv = await approvalPage(ed, Math.max(1000, end - Date.now()));
    const text = await wv.eval("document.body.innerText").catch(() => "");
    wv.close();
    if (re.test(text)) return text;
    await sleep(250);
  }
  throw new Error(`no approval page matching ${re}`);
}
const decide = (choice) => answerApproval(ed, choice);
const noGhost = async () => { const s = await promptSurfaces(ed); assert(!s.quick && !s.toasts.some((t) => /allow|deny|review|approv/i.test(t)), `no Quick Pick and no toast: ${JSON.stringify(s)}`); };
const page = async () => { for (let i = 0; i < 40; i++) { const p = await pageSession(ed).catch(() => undefined); if (p) { const ok = await p.eval("!!document.querySelector('#page-title')").catch(() => false); if (ok) return p; p.close(); } await sleep(250); } throw new Error("no Control Center page"); };
const gotoNav = async (label) => { await navTo(ed, label); };
const pageText = async () => { const p = await page(); try { return await p.eval("document.querySelector('main').innerText"); } finally { p.close(); } };
const closeActive = () => key(ed, "w", { ctrl: true, code: "KeyW", vk: 87 });
const runtimes = async () => Object.fromEntries(((await mcp(ed, "execute_status", {})).structuredContent?.runtimes ?? []).map((r) => [r.runtime, r]));
const pids = [];
const stopButtons = async () => { const p = await page(); try { return await p.eval(`[...document.querySelectorAll('main button')].filter((e) => /^Stop/.test(e.textContent.trim())).length`); } finally { p.close(); } };
const pidOf = (r) => Number(/pid (\d+)/.exec(r.structuredContent?.stdout ?? "")?.[1]);

const NESTED_PY = (file) => `import os\nprint('pid', os.getpid())\ntry:\n    await tool.write_file(path='${file}', content='from a python cell\\n')\n    print('wrote')\nexcept Exception as e:\n    print('nested', getattr(e, 'code', type(e).__name__))\n`;
const NESTED_JS = (file) => `console.log('pid', process.pid);\ntry {\n  await tool.write_file({ path: '${file}', content: 'from a js cell\\n' });\n  console.log('wrote');\n} catch (e) {\n  console.log('nested', e.code ?? e.name);\n}\n`;

let bunReady = false;
try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation");

  await check("the runtimes are reported truthfully by execute_status: Python ready on this machine, Bun provisioned from its release or not ready and saying why", async () => {
    let r;
    const end = Date.now() + (wantBun ? 240000 : 20000);
    do { r = await runtimes(); if (r.python?.state === "ready" && (!wantBun || r.bun?.state === "ready" || ["unavailable", "failed", "unsupported", "offline", "rateLimited"].includes(r.bun?.state))) break; await sleep(1500); } while (Date.now() < end);
    assert(r.python?.state === "ready", `Python is ready: ${JSON.stringify(r.python)}`);
    bunReady = r.bun?.state === "ready";
    return { python: r.python, bun: r.bun };
  });

  await check("a Python cell: the approval page shows the exact code with no Quick Pick or toast; Allow once runs it in a persistent kernel; the nested tool.write_file asks on its own and a Deny reaches the cell", async () => {
    const file = "eval-nested-py.txt";
    const marker = `marker-${Date.now()}`;
    const code = NESTED_PY(file) + `# ${marker} "quoted" \`tick\` <b>x</b>\n`;
    const c1 = call("execute", { language: "py", code, sessionId: "win-py" });
    const text = await pageMatching(/Request ID/);
    await noGhost();
    assert(/eval/.test(text) && text.includes(marker) && text.includes("await tool.write_file(path='eval-nested-py.txt'"), `the page shows the exact code: ${text.slice(0, 400)}`);
    assert(/<b>x<\/b>/.test(text), "markup in the code is shown as text, not rendered");
    await shot("eval-approval-python-dark-1440");
    await decide("allowOnce");
    const nested = await pageMatching(/write_file/);
    assert(nested.includes(file), `the nested write asks on its own and names the file: ${nested.slice(0, 300)}`);
    await noGhost();
    await shot("eval-nested-write-dark-1440");
    await decide("deny");
    const r1 = await c1.p;
    assert(r1.isError === false && r1.structuredContent.state === "completed", JSON.stringify(r1).slice(0, 400));
    assert(/nested ApprovalDenied/.test(r1.structuredContent.stdout), `the cell saw the denial: ${r1.structuredContent.stdout}`);
    assert(!existsSync(join(ed.folder, file)), "a denied nested write created nothing");
    // Same session: the kernel (and its pid) persists, and this time the nested write is allowed.
    const c2 = call("execute", { language: "py", code: NESTED_PY(file), sessionId: "win-py" });
    await pageMatching(/Request ID/); await decide("allowOnce");
    await pageMatching(/write_file/); await decide("allowOnce");
    const r2 = await c2.p;
    assert(pidOf(r2) === pidOf(r1) && alive(pidOf(r1)), `one persistent kernel process: ${pidOf(r1)} / ${pidOf(r2)}`);
    assert(/wrote/.test(r2.structuredContent.stdout) && readFileSync(join(ed.folder, file), "utf8") === "from a python cell\n", "the allowed nested write happened");
    pids.push(pidOf(r1));
    return { pid: pidOf(r1) };
  });

  await check("closing the eval approval page denies the call and runs nothing", async () => {
    const c = call("execute", { language: "py", code: "open('eval-should-not-run.txt', 'w').write('x')\n", sessionId: "win-py" });
    await pageMatching(/Request ID/);
    await closeActive();
    const r = await settle(c.p, 15000);
    assert(errCode(r) === "ApprovalDenied", `closing the page denied: ${JSON.stringify(r)?.slice(0, 300)}`);
    assert(!existsSync(join(ed.folder, "eval-should-not-run.txt")), "the code did not run");
    return { denied: true };
  });

  if (bunReady) {
    await check("a JavaScript cell on the provisioned Bun: approval with the exact code, a persistent kernel, a nested write that asks on its own", async () => {
      const file = "eval-nested-js.txt";
      const c1 = call("execute", { language: "js", code: NESTED_JS(file), sessionId: "win-js" });
      const text = await pageMatching(/Request ID/);
      assert(text.includes("await tool.write_file({ path: 'eval-nested-js.txt'"), `the page shows the exact code: ${text.slice(0, 300)}`);
      await decide("allowOnce");
      const nested = await pageMatching(/write_file/);
      assert(nested.includes(file), "the nested write names its file");
      await decide("allowOnce");
      const r = await c1.p;
      assert(r.structuredContent?.state === "completed" && /wrote/.test(r.structuredContent.stdout), JSON.stringify(r).slice(0, 400));
      assert(readFileSync(join(ed.folder, file), "utf8") === "from a js cell\n", "the write happened");
      assert(alive(pidOf(r)), "the Bun kernel process runs");
      pids.push(pidOf(r));
      return { pid: pidOf(r) };
    });
  } else skip("a JavaScript cell on the provisioned Bun", wantBun ? "Bun could not be provisioned in this run (no network or release unavailable)" : "--no-bun");

  await check("a running cell and its kernels are shown by Operations and Runtimes & Assets, and the kernel's Stop ends the process", async () => {
    const c = call("execute", { language: "py", code: "import os, time\nprint('pid', os.getpid(), flush=True)\ntime.sleep(300)\n", sessionId: "win-sleep" });
    await pageMatching(/Request ID/); await decide("allowOnce");
    await sleep(2500);
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(2500);
    await gotoNav("Operations");
    await runCommand(ed, "View: Close Panel").catch(() => undefined);
    await sleep(2500);
    const ops = await pageText();
    assert(/execute: python cell/.test(ops) && /running/i.test(ops), `Operations lists the running eval call: ${ops.slice(0, 300)}`);
    assert(!/time\.sleep|os\.getpid/.test(ops), "no code is shown");
    await shot("eval-operations-dark-1440");
    await gotoNav("Runtimes & Assets");
    { const p = await page(); try { await p.eval(`(() => { const b = [...document.querySelectorAll('main [role=tab]')].find((e) => e.textContent.trim().startsWith('Kernels')); b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); b.click(); return true; })()`); } finally { p.close(); } }
    await sleep(1200);
    const t = await pageText();
    const before = await stopButtons();
    assert(/Python/.test(t) && /kernel/i.test(t), `the page lists the kernel: ${t.slice(0, 400)}`);
    assert(!/time\.sleep|win-sleep|[A-Z]:\\/.test(t), "no code, session name or path is shown");
    await runCommand(ed, "View: Close Panel").catch(() => undefined);
    await sleep(800);
    await shot("eval-runtimes-dark-1440");
    // Stop kernel (from the page, with its confirmation).
    const p = await page();
    try {
      const rows = await p.eval(`[...document.querySelectorAll('li[data-id^="kernel."]')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
      const clicked = await p.eval(`(() => { const row = [...document.querySelectorAll('li[data-id^="kernel."]')].find((r) => /A cell is running/.test(r.innerText)); const b = row && [...row.querySelectorAll('button')].find((x) => /^Stop/.test(x.textContent.trim())); if (!b) return false; b.click(); return true; })()`);
      assert(clicked, `the kernel with the running cell has a Stop button: ${JSON.stringify(rows)}`);
    } finally { p.close(); }
    await answerPageDialog(ed, "Stop kernel");
    const r = await settle(c.p, 30000);
    assert(r !== undefined, "the running call settled once its kernel was stopped");
    const m = /pid (\d+)/.exec(r.structuredContent?.stdout ?? "");
    assert(m && (await goneWithin(Number(m[1]))), `the kernel process is gone: ${JSON.stringify(r.structuredContent)?.slice(0, 300)}`);
    await sleep(1500);
    assert((await stopButtons()) < before, "the page no longer lists the stopped kernel");
    return { state: r.structuredContent?.state };
  });

  await check("releasing the workspace stops every kernel: no orphan process remains", async () => {
    assert(pids.length > 0 && pids.every((p) => alive(p)), `kernels are running before the release: ${pids}`);
    await runCommand(ed, "CodeMCP: Deactivate");
    await sleep(1500);
    if (await evaluate(ed, `!!document.querySelector('.quick-input-widget') && document.querySelector('.quick-input-widget').style.display !== 'none'`)) await answerPick(ed, "Stop eligible & Deactivate", 5000);
    await waitFor(ed, `!document.body.innerText.includes('CodeMCP: active here')`, 30000, "the workspace to be released");
    for (const p of pids) assert(await goneWithin(p, 20000), `kernel process ${p} outlived the release`);
    return { gone: pids };
  });
} finally {
  writeFileSync(join(out, "eval-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
const skipped = report.filter((r) => r.skipped);
const failed = report.filter((r) => !r.skipped && !r.pass);
process.stdout.write(`${report.length - skipped.length - failed.length} passed, ${failed.length} failed, ${skipped.length} skipped\n`);
// A part that did not run was not verified: only the caller may leave the JavaScript runtime out.
process.exit(failed.length > 0 || (wantBun && skipped.length > 0) ? 1 : 0);
