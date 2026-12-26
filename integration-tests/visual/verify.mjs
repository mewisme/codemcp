// Checks of the presentation that only a running editor can answer, with the real extension, gateway and workspace host:
// a status click never acts, restart needs its own confirmation, idle refresh load, the page's CSP and focus behaviour, hostile
// text, and a real chat task going through the page's buttons to the native prompts. Writes a JSON report and exits non-zero on
// a failed check. usage: node integration-tests/visual/verify.mjs --out <dir> [--version 1.149.1|insiders] [--vsix <file>]
// With --vsix the extension under test is the installed package instead of this checkout, and the checks that need the development
// build (fixtures, counters) are skipped.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, clickRow, click, close, endpointToken, evaluate, key, launch, mcp, openActivity, pageSession, pickOpen, root, runCommand, screenshot, setFixture, sleep, stats, vscodeExePath, waitFor, sidebarText, navTo, modalText, answerModal } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
const vsix = arg("--vsix", undefined);
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const check = async (name, fn) => {
  try { const evidence = await fn(); report.push({ name, pass: true, evidence }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 600) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 300)}\n`); await screenshot(ed, join(out, `failed-${report.length}.png`)).catch(() => undefined); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };

const ed = await launch({ vscodeExe: vscodeExePath(version), ...(vsix ? { vsix } : { extensionDevelopmentPath: join(root, "extensions/codemcp") }), width: 1440, height: 900, theme: "dark" });
const page = async () => { for (let i = 0; i < 40; i++) { const p = await pageSession(ed).catch(() => undefined); if (p) { const ok = await p.eval("!!document.querySelector('#page-title')").catch(() => false); if (ok) return p; p.close(); } await sleep(300); } throw new Error("the Control Center page did not render"); };
const title = async () => { const p = await page(); try { return await p.eval("document.querySelector('#page-title').textContent"); } finally { p.close(); } };
try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation");
  const spawn = mcp(ed, "agent_spawn", { backend: "chatgpt-web", prompt: "Summarise the open pull requests in this repository." });
  await answerApproval(ed, "allowOnce", 20000);
  const task = (await spawn).structuredContent;
  assert(task?.agentId, "a real chat task was created");
  await sleep(4000);

  await check("a click on the gateway status row only navigates (no restart, no prompt, same endpoint token)", async () => {
    const before = endpointToken(ed);
    await clickRow(ed, "MCP Gateway");
    await sleep(1500);
    assert(!(await pickOpen(ed)), "no prompt appeared");
    assert(endpointToken(ed) === before, "the gateway was not restarted (its endpoint token is unchanged)");
    const t = await title();
    assert(t === "Connections", `the Control Center opened on Connections (saw ${t})`);
    return { page: t };
  });

  await check("clicking any status row (workspace, provider, browser, task) never opens a confirmation or changes state", async () => {
    const before = endpointToken(ed);
    for (const label of ["demo-project", "ChatGPT Web", "Camoufox", "Summarise"]) { await clickRow(ed, label); assert(!(await pickOpen(ed)), `${label}: no prompt`); }
    assert(endpointToken(ed) === before, "the gateway is untouched");
    const r = await mcp(ed, "browser_list", {});
    assert(r.structuredContent.sessions.length === 0, "opening pages of the Control Center started no browser session");
    return { sessions: r.structuredContent.sessions.length };
  });

  await check("a real task goes Open chat -> sign-in needed, through the sidebar row, with a clear next step", async () => {
    await clickRow(ed, "Open chat");
    await sleep(4000);
    const txt = await sidebarText(ed);
    assert(/Sign in to ChatGPT Web first/.test(txt) || /Log in/.test(txt), `the task now asks for sign-in: ${txt.slice(0, 200)}`);
    return { sidebar: txt.split("\n").filter((l) => /Sign in|Log in|Waiting/.test(l)).slice(0, 4) };
  });

  await check("Control Center: one h1, landmarks, every control named, one current page", async () => {
    await runCommand(ed, "CodeMCP: Open Control Center");
    await title();
    const p = await page();
    try {
      const r = await p.eval(`(() => {
        const q = (s) => [...document.querySelectorAll(s)];
        const unnamed = q('button, input, a, summary').filter((e) => !(e.getAttribute('aria-label') || e.textContent || e.getAttribute('title') || (e.id && document.querySelector('label[for="' + e.id + '"]'))).trim());
        return { h1: q('h1').length, nav: q('nav').length, main: q('main').length, header: q('header').length, current: q('nav [data-key^="nav:"][aria-current="page"], nav [data-key^="group:"][aria-current="true"]').length, unnamed: unnamed.map((e) => e.outerHTML.slice(0, 80)), lang: document.documentElement.lang };
      })()`);
      assert(r.h1 === 1 && r.main === 1 && r.nav >= 1 && r.header === 1, JSON.stringify(r));
      assert(r.current === 1, "exactly one current page");
      assert(r.unnamed.length === 0, `unnamed controls: ${JSON.stringify(r.unnamed)}`);
      return r;
    } finally { p.close(); }
  });

  await check("Control Center keyboard: Tab reaches the navigation and the page, Enter activates, focus lands on the new heading", async () => {
    const p = await page();
    let order = [];
    try {
      await p.eval(`document.querySelector('[data-key^="chip:"]').focus()`);
      const r = await evaluate(ed, "1");
      void r;
      const rect = await evaluate(ed, `(() => { const f = [...document.querySelectorAll('iframe')].find((x) => /vscode-webview/.test(x.src) || x.className.includes('webview')); return f ? (() => { const b = f.getBoundingClientRect(); return { x: b.x + 700, y: b.y + 400 }; })() : null; })()`);
      if (rect) await click(ed, rect.x, rect.y);
      await p.eval(`document.querySelector('[data-key^="chip:"]').focus()`);
      for (let i = 0; i < 14; i++) {
        await key(ed, "Tab", { code: "Tab", vk: 9 });
        await sleep(120);
        order.push(await p.eval(`(() => { const e = document.activeElement; return e ? (e.getAttribute('data-key') || e.id || e.tagName) + '|' + (e.textContent || '').trim().slice(0, 24) : null; })()`));
      }
      const visibleRing = await p.eval(`(() => { const e = document.activeElement; const s = getComputedStyle(e); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0; })()`);
      assert(order.some((o) => o && /^(nav|group):/.test(o)), `Tab reaches the navigation: ${JSON.stringify(order)}`);
      assert(visibleRing, "the focused control shows a visible focus ring");
      // The section lives in a header menu: open it with Enter, walk to the entry with the arrows and press Enter.
      await p.eval(`document.querySelector('[data-key="group:integrations"]').focus()`);
      await key(ed, "Enter", { code: "Enter", vk: 13, text: "\r" });
      await sleep(500);
      const focused = () => p.eval(`document.activeElement?.getAttribute('data-key') ?? ''`);
      for (let i = 0; i < 10 && (await focused()) !== "nav:browser"; i++) { await key(ed, "ArrowDown", { code: "ArrowDown", vk: 40 }); await sleep(150); }
      assert((await focused()) === "nav:browser", `the arrows reach the Browser entry (focus is on ${await focused()})`);
      await key(ed, "Enter", { code: "Enter", vk: 13, text: "\r" });
      await sleep(1500);
      const after = await p.eval(`document.activeElement && document.activeElement.id`);
      assert((await title()) === "Browser", "Enter on a navigation button opened the page");
      assert(after === "page-title", `focus moved to the new page heading (it is ${after})`);
      return { order, focusAfterNavigate: after };
    } finally { p.close(); }
  });

  await check("Control Center page: strict CSP, no eval, no inline script, no network, only local resources", async () => {
    const p = await page();
    try {
      const r = await p.eval(`(async () => {
        const res = {};
        res.csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null;
        try { window.eval('1'); res.eval = 'ran'; } catch { res.eval = 'blocked'; }
        try { const s = document.createElement('script'); s.textContent = 'window.__inline = 1'; document.head.append(s); res.inline = window.__inline === 1 ? 'ran' : 'blocked'; } catch { res.inline = 'blocked'; }
        try { await window.fetch('https://example.com/', { mode: 'no-cors' }); res.fetch = 'allowed'; } catch { res.fetch = 'blocked'; }
        res.remote = [...document.querySelectorAll('script[src], link[href], img[src], iframe[src]')].map((e) => e.src || e.href).filter((u) => !/^(vscode-webview|vscode-resource|https:\\/\\/[a-z0-9-]+\\.vscode-cdn\\.net|https:\\/\\/file\\+\\.vscode-resource)/.test(u) && !u.startsWith(location.origin));
        return res;
      })()`);
      assert(r.csp && /default-src 'none'/.test(r.csp) && /script-src 'nonce-/.test(r.csp) && !/unsafe-inline|unsafe-eval/.test(r.csp.replace(/style-src[^;]*/, "")), `CSP: ${r.csp}`);
      assert(r.eval === "blocked" && r.inline === "blocked" && r.fetch === "blocked", JSON.stringify(r));
      assert(r.remote.length === 0, `remote resources: ${JSON.stringify(r.remote)}`);
      return r;
    } finally { p.close(); }
  });

  if (!vsix) await check("hostile task and provider text is shown as text and runs nothing", async () => {
    const evil = `<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>[click](command:workbench.action.reloadWindow)`;
    await setFixture(ed, { agents: [{ agentId: "evil-1", state: "needs_user_action", provider: "chatgpt-web", promptPreview: evil, statusMessage: evil, createdAtUnixMs: Date.now(), updatedAtUnixMs: Date.now() }] });
    const p = await page();
    try {
      await navTo(ed, "agents");
      await sleep(1500);
      const r = await p.eval(`({ pwned: window.__pwned ?? null, img: document.querySelectorAll('img').length, scripts: [...document.querySelectorAll('main script')].length, text: document.querySelector('main').innerText.includes('<img src=x') })`);
      assert(r.pwned === null && r.img === 0 && r.scripts === 0, JSON.stringify(r));
      assert(r.text, "the markup is visible as plain text");
      return r;
    } finally { p.close(); await setFixture(ed, undefined); }
  });

  await check("a task's Cancel button reaches the native confirmation and the real host (webview -> allowlist -> command -> page dialog)", async () => {
    const p = await page();
    try {
      await navTo(ed, "agents");
      await sleep(2000);
      // Cancel waits in the selected task's own menu (the list opens the first task); it opens on a real pointer press.
      const at = await p.eval(`(() => { const b = document.querySelector('main .cc-status-line button[data-key^="menu:"]'); if (!b) return null; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      assert(at, "no task menu");
      for (const [type, extra] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]]) await p.cdp.send("Input.dispatchMouseEvent", { type, ...at, ...extra });
      await sleep(600);
      await p.eval(`[...document.querySelectorAll('[role="menuitem"]')].find((e) => /Cancel task/.test(e.textContent)).click()`);
      // A button of the page is confirmed in the page's own dialog.
      await sleep(1000);
      const text = await p.eval(`document.querySelector('[role="alertdialog"], [role="dialog"]')?.innerText ?? ""`);
      assert(/Cancel the chat task/.test(text) && /Nothing was sent by CodeMCP/.test(text), text.slice(0, 200) || "no confirmation dialog");
      await p.eval(`[...document.querySelector('[role="alertdialog"], [role="dialog"]').querySelectorAll('button')].find((e) => e.textContent.trim() === "Cancel task").click()`);
      let state;
      for (let i = 0; i < 40; i++) { state = (await mcp(ed, "agent_get", { agentId: task.agentId })).structuredContent?.state; if (state === "cancelled") break; await sleep(300); }
      assert(state === "cancelled", `the task is cancelled (state ${state})`);
      return { state };
    } finally { p.close(); }
  });

  if (!vsix) await check("idle refresh: 60 s with the sidebar visible causes no redraw churn and starts no browser", async () => {
    await sleep(2500);
    const a = stats(ed);
    assert(a, "the extension reported its counters");
    await sleep(60_000);
    const b = stats(ed);
    const d = { fetches: b.fetches - a.fetches, changes: b.changes - a.changes, redraws: b.redraws - a.redraws, seconds: Math.round((b.at - a.at) / 1000) };
    assert(d.redraws <= 3, `sidebar redraws while idle: ${JSON.stringify(d)}`);
    assert(d.fetches <= 80, `fetches while idle: ${JSON.stringify(d)}`);
    const r = await mcp(ed, "browser_list", {});
    assert(r.structuredContent.sessions.length === 0, "no browser session was started");
    return d;
  });
  if (!vsix) await check("nothing is fetched while nothing shows it: Control Center closed and the sidebar on another view", async () => {
    await runCommand(ed, "View: Close Editor");
    await openActivity(ed, "Explorer");
    // The property: with no view or page showing a fact, nothing watches it (and so nothing polls). Wait for the editor to say the views are hidden.
    let w;
    for (let i = 0; i < 40; i++) { w = stats(ed); if (w && w.watched === 0) break; await sleep(500); }
    assert(w && w.watched === 0, `a watcher is still registered with nothing visible: ${JSON.stringify(w)}`);
    await sleep(2500);
    const a = stats(ed);
    await sleep(12_000);
    const b = stats(ed);
    assert(b.fetches === a.fetches, `fetches while hidden: ${b.fetches - a.fetches} ${JSON.stringify(Object.fromEntries(Object.keys(b).filter((k) => k.startsWith("fetched_")).map((k) => [k, b[k] - (a[k] ?? 0)])))}`);
    await openActivity(ed, "CodeMCP");
    await sleep(2500);
    assert(stats(ed).fetches > b.fetches, "fetching resumes when a view is shown again");
    return { hiddenFetches: b.fetches - a.fetches };
  });

  await check("Restart Gateway is an explicit verb: it asks first, Cancel keeps the gateway, Restart replaces it", async () => {
    const t0 = endpointToken(ed);
    await runCommand(ed, "CodeMCP: Restart Gateway");
    const text = await modalText(ed);
    assert(/Restart the CodeMCP gateway/.test(text) && /token changes/.test(text) && /marked interrupted/.test(text), `the prompt says what happens: ${text.slice(0, 160)}`);
    await answerModal(ed, "Cancel");
    await sleep(2500);
    assert(endpointToken(ed) === t0, "Cancel left the gateway alone");
    await runCommand(ed, "CodeMCP: Restart Gateway");
    await answerModal(ed, "Restart gateway");
    await waitFor(ed, `true`, 1000);
    let t1 = t0;
    for (let i = 0; i < 60 && t1 === t0; i++) { await sleep(500); t1 = endpointToken(ed); }
    assert(t1 !== t0, "the gateway was replaced after the explicit confirmation");
    await sleep(3000);
    return { replaced: true };
  });

  await screenshot(ed, join(out, "verify-final.png"));
} finally {
  writeFileSync(join(out, "verify-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
const failed = report.filter((r) => !r.pass);
process.stdout.write(`${report.length - failed.length}/${report.length} checks passed\n`);
process.exit(failed.length ? 1 : 0);
