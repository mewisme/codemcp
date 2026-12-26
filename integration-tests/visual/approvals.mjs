// Approvals in a real VS Code window with the real extension, gateway and workspace host: the approval page opens directly (no
// Quick Pick, no toast), "Open in Editor" / "Open Diff" open read-only documents in the group beside it, closing a preview never
// decides, closing the page denies and the previews go away with it.
// usage: node integration-tests/visual/approvals.mjs --out <dir> [--version 1.150.0|stable|insiders]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, approvalPage, click, close, evaluate, key, launch, mcp, openActivity, promptSurfaces, root, runCommand, screenshot, sleep, typeText, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.150.0");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark", settings: { "diffEditor.renderSideBySide": true, "diffEditor.useInlineViewWhenSpaceIsLimited": false } });
const shot = (name) => screenshot(ed, join(out, `${name}.png`));
const check = async (name, fn) => {
  try { report.push({ name, pass: true, evidence: await fn() }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 600) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 400)}\n`); await shot(`fail-${report.length}`).catch(() => undefined); }
};
const pageEval = async (expr) => { const wv = await approvalPage(ed, 20000); try { return await wv.eval(expr); } finally { wv.close(); } };
/** Clicks the page's button whose label starts with `label` (a user pressing it). */
const pressInPage = (label) => pageEval(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(label)})); if (!b) return false; b.click(); return true; })()`);
/** Tabs of the editor area: label and the x position of their group. */
const tabs = () => evaluate(ed, `[...document.querySelectorAll('.editor-group-container .tab')].map((t) => ({ label: t.getAttribute('aria-label') || '', x: Math.round(t.closest('.editor-group-container').getBoundingClientRect().x), cx: Math.round(t.getBoundingClientRect().x + t.getBoundingClientRect().width / 2), cy: Math.round(t.getBoundingClientRect().y + t.getBoundingClientRect().height / 2) }))`);
const tabNamed = async (re, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const t = (await tabs()).find((x) => re.test(x.label)); if (t) return t; await sleep(250); } throw new Error(`no tab matching ${re}`); };
const noTab = async (re, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (!(await tabs()).some((x) => re.test(x.label))) return true; await sleep(250); } return false; };
/** Ctrl+W: closes the active editor like a user would (the command palette ranks "Close All Editors" first). */
const closeActive = () => key(ed, "w", { ctrl: true, code: "KeyW", vk: 87 });
const settle = (p, ms = 15000) => Promise.race([p, sleep(ms).then(() => undefined)]);
const errCode = (r) => r?.structuredContent?.error?.code;
let seq = 0;
const run = (args) => { const call = mcp(ed, "run_command", args); const box = { done: undefined }; call.then((r) => { box.done = r; }); return { call, box }; };

try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation");

  await check("a command approval opens the page directly: no Quick Pick, no toast, exact command, Deny focused", async () => {
    const cmd = `echo exact-${++seq}-${"x".repeat(900)}`;
    const { call, box } = run({ command: cmd });
    const text = await pageEval("document.body.innerText");
    const surfaces = await promptSurfaces(ed);
    assert(!surfaces.quick && !surfaces.toasts.some((t) => /allow|deny|review|approv/i.test(t)), `no Quick Pick and no toast: ${JSON.stringify(surfaces)}`);
    assert(text.includes(cmd), "the page shows the whole command, not a clipped summary");
    assert(/Shell/.test(text) && /Directory/.test(text), `the page says what runs it and where: ${text.slice(0, 300)}`);
    assert(/Expires in/.test(text), "a countdown is shown");
    const focused = await pageEval("document.activeElement && document.activeElement.dataset.choice");
    assert(focused === "deny", `Deny has the focus, not ${focused}`);
    await shot("approval-direct-dark-1440");
    await answerApproval(ed, "deny", 5000);
    assert(errCode(await settle(call)) === "ApprovalDenied", "Deny denied the call");
    assert(box.done !== undefined, "the call settled");
    return { shell: /Shell\s*(.*)/.exec(text)?.[1] };
  });

  await check("a forged message from outside the page decides nothing, and Escape denies", async () => {
    const { call, box } = run({ command: `echo forged-${++seq}` });
    await approvalPage(ed, 20000).then((w) => w.close());
    await evaluate(ed, "window.postMessage({ type: 'decide', choice: 'allowOnce' }, '*')");
    await sleep(1200);
    assert(box.done === undefined, "a forged message did not decide");
    await pageEval("(() => { setTimeout(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), 30); return true; })()");
    assert(errCode(await settle(call)) === "ApprovalDenied", "Escape denied the call");
  });

  await check("Open in Editor opens the exact text read-only, in the group to the right, in the right language; closing it decides nothing", async () => {
    const body = "def hello():\n    return 'preview-" + ++seq + "'\n";
    const call = mcp(ed, "write_file", { path: "preview-sample.py", content: body });
    let decided;
    call.then((r) => { decided = r; });
    const text = await pageEval("document.body.innerText");
    assert(text.includes("return 'preview-"), "the page shows the whole content");
    assert(await pressInPage("Open in Editor"), "the page has an Open in Editor button");
    const page = await tabNamed(/CodeMCP approval/);
    const prev = await tabNamed(/preview-sample\.py/);
    assert(prev.x > page.x, `the preview is in the group to the right (approval x=${page.x}, preview x=${prev.x})`);
    // the preview, activated like a user would
    await click(ed, prev.cx, prev.cy);
    await sleep(800);
    const lang = await evaluate(ed, `(document.querySelector('[id="status.editor.mode"]')?.innerText ?? '').trim()`);
    assert(/python/i.test(lang), `the language is Python, not "${lang}"`);
    const shown = await evaluate(ed, `[...document.querySelectorAll('.editor-instance .view-lines')].map((e) => e.innerText).join('|')`);
    assert(shown.includes("preview-"), "the editor shows the subject");
    // read-only: typing changes nothing
    await evaluate(ed, `document.querySelector('.editor-group-container.active .monaco-editor textarea')?.focus()`);
    await typeText(ed, "INSERTED");
    await sleep(400);
    const after = await evaluate(ed, `[...document.querySelectorAll('.editor-instance .view-lines')].map((e) => e.innerText).join('|')`);
    assert(!after.includes("INSERTED"), "typing into the preview changed nothing");
    assert(!existsSync(join(ed.folder, "preview-sample.py")), "no file was written to the workspace");
    await shot("approval-preview-beside-dark-1440");
    // closing the preview never decides
    await closeActive();
    await sleep(1000);
    assert(await noTab(/preview-sample\.py/), "the preview tab closed");
    assert(decided === undefined, `closing the preview did not decide the approval: ${JSON.stringify(decided ?? null).slice(0, 300)}`);
    assert((await tabs()).some((t) => /CodeMCP approval/.test(t.label)), "the approval page is still open");
    // closing the approval page denies and leaves no preview behind
    await pressInPage("Open in Editor");
    await tabNamed(/preview-sample\.py/);
    const ap = await tabNamed(/CodeMCP approval/);
    await click(ed, ap.cx, ap.cy);
    await sleep(500);
    await closeActive();
    assert(errCode(await settle(call)) === "ApprovalDenied", `closing the approval page denied the call: ${JSON.stringify(decided ?? null).slice(0, 200)}`);
    assert(await noTab(/preview-sample\.py/), "the preview went away with its request");
    assert(!existsSync(join(ed.folder, "preview-sample.py")), "the denied file was not written");
    return { language: lang };
  });

  await check("an edit proposal offers the whole patch and a diff of the exact before and after, in the right group", async () => {
    const before = "head\n<<<<<<< ours\nmine line\n=======\ntheirs line\n>>>>>>> theirs\ntail\n";
    writeFileSync(join(ed.folder, "conflict.txt"), before);
    await sleep(2500);
    const plan = await mcp(ed, "git_resolve_preview", { path: "conflict.txt", region: 1, choice: "both" });
    assert(plan?.isError === false, `git_resolve_preview gave a proposal: ${JSON.stringify(plan).slice(0, 300)}`);
    const call = mcp(ed, "edit_apply", { proposalId: plan.structuredContent.proposalId });
    const text = await pageEval("document.body.innerText");
    assert(/conflict\.txt/.test(text), "the page lists the file");
    const previews = await pageEval("[...document.querySelectorAll('button[data-preview]')].map((b) => ({ label: b.textContent.trim(), title: b.title }))");
    // the diff is linked beside the change it shows (its title names the file); the whole patch stays in the review list
    assert(previews.length === 2 && previews[0].label === "Open native diff" && /Open Diff 1\/1: conflict\.txt/.test(previews[0].title) && /^Open complete patch/.test(previews[1].label), `previews: ${JSON.stringify(previews)}`);
    assert(await pressInPage("Open native diff"), "pressed Open Diff");
    await waitFor(ed, `!!document.querySelector('.monaco-diff-editor')`, 10000, "a diff editor");
    await sleep(800);
    const sides = await evaluate(ed, `(() => { const d = document.querySelector('.monaco-diff-editor'); const t = (s) => d.querySelector(s)?.innerText ?? ''; return { original: t('.editor.original .view-lines').replace(/\u00a0/g, ' '), modified: t('.editor.modified .view-lines').replace(/\u00a0/g, ' ') }; })()`);
    assert(/<<<<<<< ours/.test(sides.original) && /mine line/.test(sides.original), `left is the file as it is now: ${sides.original}`);
    assert(!/<<<<<<<|=======/.test(sides.modified) && /mine line/.test(sides.modified) && /theirs line/.test(sides.modified), `right is the proposal's result: ${sides.modified}`);
    const group = await tabNamed(/conflict\.txt|Diff/i);
    const page = await tabNamed(/CodeMCP approval/);
    assert(group.x > page.x, "the diff is in the group beside the page");
    await shot("approval-diff-dark-1440");
    await answerApproval(ed, "deny", 5000);
    assert(errCode(await settle(call)) === "ApprovalDenied", "Deny denied edit_apply");
    assert(readFileSync(join(ed.folder, "conflict.txt"), "utf8") === before, "the workspace was not touched by the preview or the denial");
    assert(await noTab(/Open Diff|conflict\.txt \(/i, 8000), "the diff tab went away with its request");
    return { original: sides.original.slice(0, 60), modified: sides.modified.slice(0, 60) };
  });
} finally {
  writeFileSync(join(out, "approvals-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
process.exit(report.every((r) => r.pass) ? 0 : 1);
