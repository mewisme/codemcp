// Operations, Permissions, deactivation and the complete-detail approval, in a real VS Code window with the real extension, gateway,
// workspace host and real child processes: screenshots plus the checks that only a running editor can answer.
// usage: node integration-tests/visual/operations.mjs --out <dir> [--version stable|insiders|x.y.z]
// Real: everything (processes, gateway, Quick Picks, the approval panel). No fixture is used.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, approvalPage, clickRow, promptSurfaces, close, evaluate, launch, mcp, openActivity, pageSession, pickText, root, runCommand, screenshot, setTheme, sleep, vscodeExePath, waitFor, resize, sidebarText, navTo, pageDialogText, answerPageDialog, answerModal, pressText, answerPick } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
const LONG = 'node -e "setTimeout(function(){},120000)"';

const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark" });
const shot = async (name) => { await screenshot(ed, join(out, `${name}.png`)); process.stdout.write(`shot ${name}\n`); };
const check = async (name, fn) => {
  try { const evidence = await fn(); report.push({ name, pass: true, evidence }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 600) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 300)}\n`); await shot(`fail-${report.length}`).catch(() => undefined); }
};
const page = async () => { for (let i = 0; i < 40; i++) { const p = await pageSession(ed).catch(() => undefined); if (p) { const ok = await p.eval("!!document.querySelector('#page-title')").catch(() => false); if (ok) return p; p.close(); } await sleep(300); } throw new Error("no Control Center page"); };
const gotoNav = (label) => navTo(ed, label);
const pageText = async () => { const p = await page(); try { return await p.eval("document.querySelector('main').innerText"); } finally { p.close(); } };
const approve = async (choice = "allowOnce") => answerApproval(ed, choice, 20000);
const workspace = ed.folder;

try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation");
  await sleep(1000);

  await check("Overview names the workspace, the permission mode, running operations and waiting approvals", async () => {
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(2500);
    await shot("01-overview-dark-1440");
    const t = await pageText();
    assert(/Ask for Approval/.test(t), "the mode is named");
    assert(/operation/i.test(t) && /approval/i.test(t), "operations and approvals are counted");
    const side = await sidebarText(ed);
    assert(/Permissions|Ask for Approval/.test(side), `the sidebar shows the mode: ${side.slice(0, 160)}`);
    return { overview: t.slice(0, 200) };
  });

  await check("a real long-running process shows up in Operations, linked to its call, with no command line", async () => {
    const started = mcp(ed, "process_start", { command: LONG });
    await approve();
    const r = await started;
    assert(r.isError === false, JSON.stringify(r));
    await gotoNav("Operations");
    await runCommand(ed, "View: Close Panel").catch(() => undefined);
    await sleep(4000);
    const t = await pageText();
    assert(/process_start/.test(t) && /running/i.test(t), `the process is listed: ${t.slice(0, 300)}`);
    assert(!/120000|setTimeout/.test(t), "no command line is shown");
    await shot("02-operations-running-dark-1440");
    return { listed: true };
  });

  await check("Stop asks first, says requested, and the process really ends", async () => {
    const p = await page();
    try { await p.eval(`(() => { const b = [...document.querySelectorAll('main button')].find((e) => e.textContent.trim() === 'Stop' && e.getAttribute('aria-disabled') !== 'true'); if (!b) throw new Error('no Stop button'); b.click(); return true; })()`); } finally { p.close(); }
    const q = await pageDialogText(ed);
    assert(/Stop/.test(q) && /Cancel/.test(q), `the confirmation says what it does: ${q?.slice(0, 200)}`);
    await shot("03-stop-confirmation-dark-1440");
    await answerPageDialog(ed, "Stop operation");
    await sleep(5000);
    assert(/Nothing is running/.test(await pageText()), "the process left the running list");
    { const p = await page(); try { await p.eval(`(() => { const b = [...document.querySelectorAll('main [role=tab]')].find((e) => e.textContent.trim().startsWith('History')); b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); b.click(); return true; })()`); } finally { p.close(); } }
    await sleep(2000);
    const t = await pageText();
    assert(/process_start[\s\S]*(Stopped|Confirmed|Cancelled|Ended|Completed)/i.test(t), `the page shows the outcome: ${t.slice(0, 600)}`);
    await shot("04-operations-stopped-dark-1440");
    return { after: t.slice(0, 200) };
  });

  await check("Permissions: five modes, a matrix with words, Auto Execute applies at once, Full Control asks and Cancel keeps the mode", async () => {
    await gotoNav("Permissions");
    await sleep(1500);
    const t = await pageText();
    for (const m of ["Read Only", "Ask for Approval", "Auto Execute", "Trusted Workspace", "Full Control"]) assert(t.includes(m), `${m} is offered`);
    const press = async (text) => { const p = await page(); try { assert(await pressText(p, text), `no enabled "${text}" control`); } finally { p.close(); } await sleep(1800); };
    // Choosing a mode only shows its rows of the policy matrix; the explicit button applies it.
    const open = async (label) => {
      const p = await page();
      try { await p.eval(`(() => { const b = [...document.querySelectorAll('main .cc-row-hit')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(label)})); if (!b) throw new Error('no mode ${label}'); if (!b.closest('[data-selected]')) b.click(); return true; })()`); } finally { p.close(); }
      await sleep(800);
    };
    await open("Read Only");
    const readOnly = await pageText();
    assert(/allow/i.test(readOnly) && /denied/i.test(readOnly), "the matrix uses words");
    await open("Ask for Approval");
    assert(/ask first/i.test(await pageText()), "the matrix says when it asks first");
    await shot("05-permissions-dark-1440");
    const pick = async (label) => {
      await open(label);
      await press(`Switch to ${label}`);
    };
    const current = async () => /In use\s*·\s*Auto Execute/.test(await pageText());
    await pick("Auto Execute");
    assert(await current(), "Auto Execute is the current mode");
    await pick("Full Control");
    const q = await pageDialogText(ed);
    assert(/Full Control/.test(q) && /Cancel/.test(q), `a warning with a Cancel: ${q?.slice(0, 240)}`);
    await shot("06-full-control-confirmation-dark-1440");
    await answerPageDialog(ed, "Cancel");
    await sleep(1500);
    assert(await current(), "Cancel kept Auto Execute");
    return { kept: "auto_execute" };
  });

  await check("under Auto Execute a command runs with no prompt, a write still asks", async () => {
    const run = await mcp(ed, "run_command", { command: "echo auto" });
    assert(run.isError === false, JSON.stringify(run));
    const w = mcp(ed, "write_file", { path: "visual-write.txt", content: "x" });
    const wv = await approvalPage(ed, 15000);
    const text = await wv.eval("document.body.innerText").finally(() => wv.close());
    assert(/write_file/.test(text) && /visual-write/.test(text), `the page names the write and shows its content: ${text?.slice(0, 200)}`);
    const surfaces = await promptSurfaces(ed);
    assert(!surfaces.quick && !surfaces.toasts.some((t) => /allow|deny|review|approv/i.test(t)), `no Quick Pick and no toast came first: ${JSON.stringify(surfaces)}`);
    await shot("07-write-asks-under-auto-execute-dark-1440");
    await answerApproval(ed, "deny", 5000);
    const denied = await w;
    assert(denied.structuredContent?.error?.code === "ApprovalDenied", JSON.stringify(denied));
    return { denied: true };
  });

  await check("a commit plan opens the approval page directly; forged page messages do nothing; Deny denies", async () => {
    const gitExe = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "git";
    const sh = (...a) => execFileSync(gitExe, a, { cwd: workspace, stdio: "pipe" });
    sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
    writeFileSync(join(workspace, "visual-commit.txt"), "first\n"); sh("add", "-A"); sh("commit", "-q", "-m", "chore: seed");
    writeFileSync(join(workspace, "visual-commit.txt"), "first\nsecond line added for the plan\n");
    await sleep(3000);
    const plan = await mcp(ed, "git_commit_plan", { groups: [{ message: "docs: add a second line", files: [{ path: "visual-commit.txt" }] }] });
    assert(plan.isError === false, JSON.stringify(plan).slice(0, 300));
    const planId = plan.structuredContent.planId;
    let settled;
    const apply = mcp(ed, "git_commit_apply", { planId }).then((r) => { settled = r; return r; });
    // Every approval is the themed page, opened directly.
    const surface = async () => {
      const wv = await pageSession(ed, "Request ID").catch(() => undefined);
      if (wv) { try { return { kind: "panel", txt: await wv.eval("document.body.innerText") }; } finally { wv.close(); } }
      return undefined;
    };
    let seen;
    for (let i = 0; i < 80 && !seen && !settled; i++) { seen = await surface(); if (!seen) await sleep(250); }
    assert(seen, `the approval page opened (call result: ${JSON.stringify(settled ?? null).slice(0, 300)})`);
    await sleep(800);
    await shot("08-approval-detail-dark-1440");
    assert(/visual-commit|second line added|docs: add a second line/.test(seen.txt), `the approval shows what will be committed: ${seen.txt.slice(0, 300)}`);
    // A forged message from outside the panel must decide nothing: the call is still waiting.
    await evaluate(ed, "window.postMessage({ type: 'decide', choice: 'allowOnce' }, '*')");
    await sleep(1200);
    assert(settled === undefined, "a forged message did not decide the approval");
    // Deny from the real page
    await answerApproval(ed, "deny", 5000);
    const result = await Promise.race([apply, sleep(10000).then(() => undefined)]);
    assert(result?.structuredContent?.error?.code === "ApprovalDenied", `Deny denied the call: ${JSON.stringify(result ?? null).slice(0, 200)}`);
    return { surface: seen.kind };
  });

  await check("Deactivate lists what blocks it and Stop eligible & Deactivate releases the workspace after the process ended", async () => {
    const started = mcp(ed, "process_start", { command: LONG });
    await approve().catch(() => undefined);
    await started.catch(() => undefined);
    await sleep(1500);
    await runCommand(ed, "CodeMCP: Deactivate");
    await waitFor(ed, `!!document.querySelector('.quick-input-widget') && document.querySelector('.quick-input-widget').style.display !== 'none'`, 15000, "the blockers list");
    const q = await pickText(ed);
    // A choice list, so there is no Cancel row: Escape keeps everything as it is.
    assert(/Stop eligible/.test(q) && /Open Operations/.test(q), `the blockers and the choices: ${q?.slice(0, 300)}`);
    await shot("09-deactivate-blockers-dark-1440");
    await answerPick(ed, "Stop eligible & Deactivate", 5000);
    await waitFor(ed, `!document.body.innerText.includes('CodeMCP: active here')`, 20000, "the workspace to be released");
    await sleep(1500);
    await shot("10-released-dark-1440");
    return { released: true };
  });

  // The sign-in page is a real Camoufox window, outside VS Code and without a DevTools port: what can be asserted from here is
  // that the browser process started and stays up, and that the window asks the person to finish.
  await check("Sign in opens a browser that stays open and the account asks to finish signing in", async () => {
    const browsers = () => execFileSync("tasklist", ["/fo", "csv", "/nh"]).toString().split("\n").filter((l) => /^"(camoufox|camoucat)/i.test(l)).map((l) => l.split(",")[1]);
    const before = new Set(browsers());
    await openActivity(ed, "CodeMCP");
    await clickRow(ed, "ChatGPT Web"); await sleep(1500);
    await clickRow(ed, "Sign in");
    await answerModal(ed, "Open sign-in tab");
    await sleep(10000);
    const started = browsers().filter((pid) => !before.has(pid));
    assert(started.length > 0, "a sign-in browser started");
    await sleep(3000);
    const alive = new Set(browsers());
    assert(started.some((pid) => alive.has(pid)), "the browser stayed open");
    const side = await sidebarText(ed);
    assert(/Done signing in/.test(side), `the account asks to finish: ${side.slice(0, 300)}`);
    return { processes: started.length };
  });

  // layout checks of the new pages in the other themes and a narrow editor
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation").catch(() => undefined);
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(2500);
  for (const [theme, tag] of [["light", "light"], ["hc", "hc"], ["hcLight", "hclight"]]) {
    await setTheme(ed, theme);
    await sleep(1500);
    await gotoNav("Operations"); await sleep(1500); await shot(`11-operations-${tag}-1440`);
    await gotoNav("Permissions"); await sleep(1500); await shot(`12-permissions-${tag}-1440`);
  }
  await setTheme(ed, "dark");
  await resize(ed, 760, 900); await sleep(1500);
  await gotoNav("Operations").catch(() => undefined); await shot("13-operations-narrow-dark-760");
  await gotoNav("Permissions").catch(() => undefined); await shot("14-permissions-narrow-dark-760");
} finally {
  writeFileSync(join(out, "operations-report.json"), JSON.stringify(report, null, 2));
  // Keep the extension's own log (the window is deleted on close): it says why an approval did not appear.
  const walk = (d) => (existsSync(d) ? readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; }) : []);
  for (const p of walk(join(ed.work, "user", "logs")).filter((x) => /codemcp/i.test(x) && x.endsWith(".log"))) { mkdirSync(join(out, "logs"), { recursive: true }); cpSync(p, join(out, "logs", p.split(/[\\/]/).slice(-2).join("_"))); }
  await close(ed);
}
process.exit(report.every((r) => r.pass) ? 0 : 1);
