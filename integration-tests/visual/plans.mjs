// The Plans route and the plan review page in a real VS Code window with the real extension, gateway and plan store. Real plans are
// written through the real MCP endpoint by two legacy sessions (A enters Plan Mode and writes; B only records progress), approved
// on the real review page, and then shown in the Control Center and on the review page (with a diff against the approved revision and
// the "Approve and end that session's Plan Mode" button). Only the rows of the sessions table are a fixture.
// usage: node integration-tests/visual/plans.mjs --out .local/ui-plans [--version 1.149.1] [--widths 1440,520]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditExpression } from "./audit.mjs";
import { answerApproval, clearWebviewSize, close, launch, navTo, openActivity, pageSession, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, sleep, vscodeExePath, waitFor, withCC } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
const widths = arg("--widths", "1080,520").split(",").map(Number);
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const note = (s) => process.stdout.write(`${s}\n`);

const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark" });

// ---- a legacy MCP session (Mcp-Session-Id): the only way a local client has a session a plan-mode state can belong to
const endpoint = () => JSON.parse(readFileSync(join(ed.work, "state", "mcp-endpoint.json"), "utf8"));
async function legacySession() {
  const ep = endpoint();
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}` };
  const init = await globalThis.fetch(ep.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "visual-qa", version: "1" } } }) });
  const sid = init.headers.get("mcp-session-id");
  if (!sid) throw new Error(`no session id: ${init.status} ${(await init.text()).slice(0, 200)}`);
  const h = { ...headers, "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" };
  await globalThis.fetch(ep.url, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  let n = 1;
  return async (name, args = {}) => {
    const p = globalThis.fetch(ep.url, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }) }).then((r) => r.json());
    // Tools above Read ask the person first; answer like one (a call that needs no approval simply finishes first).
    const done = await Promise.race([p.then(() => true), sleep(2500).then(() => false)]);
    if (!done) await answerApproval(ed, "allowOnce", 10000).catch(() => undefined);
    const r = (await p).result;
    if (!r || r.isError) throw new Error(`${name} failed: ${JSON.stringify(r).slice(0, 300)}`);
    return r.structuredContent ?? r;
  };
}

const section = (n, title, extra = "") => `## ${n}. ${title}\n\n${extra}`;
const BODY = (rev) => `# Add Plan Mode to the gateway${rev > 1 ? " (revision " + rev + ")" : ""}

${section(1, "Goal, success criteria, scope, out of scope", `Let a main agent plan safely and hand a **human-approved** revision to another agent. Success: the reviewer reads every line; nothing is approved silently. Out of scope: a goal loop, \`principal-wide\` locks.\n\n`)}${section(2, "Decisions", `- Plan Mode belongs to one session, not to the workspace.\n- Approval is a human decision in the Control Center.\n${rev > 1 ? "- The review page also shows a diff against the previous approval.\n" : ""}\n`)}${section(3, "Design", Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1} of the design: the store keeps immutable revisions, \`user_edit\` uses compare-and-swap, and every hash is pinned (sha256 of the exact UTF-8 body) so a stale review can never approve a newer text.\n\n`).join(""))}${section(4, "Impact map", "- `crates/gateway/src/plan_mode.rs`\n- `extensions/codemcp/src/ui/plans-review.ts`\n- [the spec](https://example.com/spec) and an image ![diagram](x.png)\n\n")}${section(5, "Implementation steps", "1. s1 Store and rules\n2. s2 Gateway tools\n3. s3 Control Center\n\n")}${section(6, "Verification per step", "```\ncargo test -p codemcp-plans\npnpm exec vitest run\n```\n\n")}${section(7, "Risks and rollback", "> Stale plans are the main risk; compare-and-swap refuses them.\n\n")}${section(8, "Unknowns and assumptions", "- [UNVERIFIED] behaviour of the editor provider on 1.82.\n\n")}${section(9, "Sources", "- https://example.com/spec (read 2026-12-16)\n")}`;
const LEDGER = {
  goal: { text: "Hand a human-approved plan revision to another agent", successCriteria: ["a person approves in the Control Center", "the implementor reads the pinned revision"] },
  constraints: { fixed: ["no self approval"], userSet: [] },
  lockedDecisions: [
    { id: "d1", decision: "Plan Mode is per session, never workspace wide", why: "other agents must keep working", rejectedAlternatives: ["a workspace flag", "a sixth permission mode"], source: "agent-reported" },
    { id: "d2", decision: "Approval happens only on the review page", why: "the whole plan must be read first", rejectedAlternatives: ["a gateway approval"], source: "agent-reported" },
  ],
  openItems: [{ id: "o1", text: "How many revisions may a plan keep?", blocking: true, recommendedDefault: "50" }, { id: "o2", text: "Name of the implement prompt button", blocking: false }],
  assumptions: [{ text: "one connector per main agent", tag: "I" }],
  risks: [{ risk: "a stale review approves new text", mitigation: "hashes and revisions are pinned and re-checked by the store" }],
  sources: [{ url: "https://example.com/spec", readOn: "2026-12-16", supports: "the nine section template", tag: "W" }],
  steps: [
    { id: "s1", title: "Store and rules", dependsOn: [], parallelizable: false, acceptanceCriteria: ["tests pass"], verification: [{ type: "command", value: "cargo test -p codemcp-plans" }] },
    { id: "s2", title: "Gateway tools", dependsOn: ["s1"], parallelizable: false, acceptanceCriteria: [], verification: [] },
    { id: "s3", title: "Control Center", dependsOn: ["s1", "s2"], parallelizable: true, acceptanceCriteria: ["the page renders"], verification: [{ type: "manual", value: "open the Plans page" }] },
  ],
};

const audit = (label) => withCC(ed, (p) => p.eval(auditExpression({}))).then((a) => { report.push({ label, issues: a.issues }); if (a.issues.length) note(`AUDIT ${label}: ${a.issues.slice(0, 6).map((i) => `${i.kind} ${i.el}: ${i.detail}`).join(" | ")}`); });
const shot = async (name) => { await screenshot(ed, join(out, `${name}.png`)); note(`shot ${name}`); };
const press = (page, text, scope = "main") => page.eval(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(scope)} + " button, " + ${JSON.stringify(scope)} + " [role=tab], " + ${JSON.stringify(scope)} + " [data-key]")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)}) && !e.disabled); if (!b) return false; b.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); b.click(); return true; })()`);
// Selected by its decision buttons: the Control Center's plan detail shows the same words, and once it is hidden behind the review tab it stops answering.
const reviewPage = async (ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const p = await pageSession(ed, undefined, `!!document.querySelector('button[data-choice="approve"]')`).catch(() => undefined); if (p) return p; await sleep(300); } throw new Error("no review page"); };

try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here')`, 20000, "activation");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(2500);

  // ---- seed real plans
  const A = await legacySession();
  const B = await legacySession();
  await A("plan_mode_enter", {});
  const p1 = await A("plan_create", { title: "Add Plan Mode to the gateway", body: BODY(1), ledger: LEDGER });
  const id1 = p1.plan?.planId ?? p1.planId;
  note(`plan1 ${id1}`);
  await A("plan_create", { title: "Importer cleanup", body: "# Importer cleanup\n\n## 1. Goal\nRemove the duplicate importer.\n", ledger: { ...LEDGER, steps: LEDGER.steps.slice(0, 1) } });
  note("submit 1"); await A("plan_submit", { planId: id1, expectedRevision: 1, expectedLedgerVersion: 1 }); note("submitted 1");
  await navTo(ed, "plans", 1500);
  await withCC(ed, (p) => press(p, "Review"));
  const rp = await reviewPage();
  await rp.eval(`(() => { setTimeout(() => document.querySelector('button[data-choice="approve"]').click(), 30); return true; })()`); rp.close();
  await sleep(2500);
  const read = await B("plan_read", { planId: id1 });
  const approved = read.plan?.approved ?? read.approved;
  note(`approved ${JSON.stringify(approved)?.slice(0, 120)}`);
  const pr = await B("plan_progress", { planId: id1, stepId: "s1", outcome: "done", expectedProgressVersion: 1, approvedRevision: approved.revision, approvedLedgerHash: approved.ledgerHash });
  await B("plan_progress", { planId: id1, stepId: "s2", outcome: "started", expectedProgressVersion: pr.progressVersion, approvedRevision: approved.revision, approvedLedgerHash: approved.ledgerHash });
  await A("plan_update", { planId: id1, expectedRevision: 1, body: BODY(2) });
  await A("plan_submit", { planId: id1, expectedRevision: 2, expectedLedgerVersion: 1 });

  // ---- the Control Center, real data; the sessions table is a fixture (a stamped and an unstamped session)
  const t0 = Date.now();
  await setFixture(ed, { planSessions: [
    { handle: "sess-a1b2c3d4e5f6a7b8", principal: "chatgpt-connector", transport: "openai-tunnel", workspace: "ws1:0123456789abcdef0123456789abcdef", state: "planning", stamped: true, enteredAtUnixMs: t0 - 900_000, lastSeenUnixMs: t0 - 20_000, idleExpiresAtUnixMs: t0 + 23 * 3_600_000 },
    { handle: "sess-f9e8d7c6b5a49382", principal: "gemini-connector", transport: "oauth", workspace: "ws1:0123456789abcdef0123456789abcdef", state: "planning", stamped: false, enteredAtUnixMs: t0 - 60_000, lastSeenUnixMs: t0 - 5_000, idleExpiresAtUnixMs: t0 + 3_000_000 },
  ] });
  for (const theme of ["dark", "light"]) {
    await setTheme(ed, theme);
    for (const width of widths) {
      await clearWebviewSize(ed);
      await setWebviewSize(ed, 1080, 800);
      await navTo(ed, "plans", 1500);
      await setWebviewSize(ed, width, 800);
      await sleep(500);
      await shot(`plans-list-${theme}-${width}`);
      await audit(`list ${theme} ${width}`);
      await withCC(ed, (p) => press(p, "Add Plan Mode"));
      await sleep(1500);
      await shot(`plans-detail-draft-${theme}-${width}`);
      await audit(`draft ${theme} ${width}`);
      for (const [tab, key] of [["Ledger", "ledger"], ["History", "history"], ["Implement", "implement"]]) {
        await withCC(ed, (p) => press(p, tab));
        await sleep(900);
        await shot(`plans-detail-${key}-${theme}-${width}`);
        await audit(`${key} ${theme} ${width}`);
      }
      // The open plan closes by pressing its row again.
      await withCC(ed, (p) => p.eval(`(() => { const b = document.querySelector('main .cc-row[data-selected] .cc-row-hit'); if (!b) return false; b.click(); return true; })()`));
      await sleep(800);
    }
  }
  await clearWebviewSize(ed);

  // ---- the review page (the plan is in review again, with a diff against the approved revision)
  for (const theme of ["dark", "light"]) {
    await setTheme(ed, theme);
    await navTo(ed, "plans", 1200);
    await withCC(ed, (p) => press(p, "Review"));
    const page = await reviewPage();
    for (const width of widths) {
      await setWebviewSize(ed, width, 800);
      await sleep(600);
      const metrics = await page.eval(`(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, buttons: [...document.querySelectorAll('footer button')].map((b) => b.textContent.trim()), end: !!document.querySelector('button[data-choice="approveEnd"]') }))()`);
      note(`review ${theme} ${width}: ${JSON.stringify(metrics)}`);
      report.push({ label: `review ${theme} ${width}`, metrics });
      for (const [i, y] of [0, 0.35, 0.7, 1].entries()) {
        await page.eval(`(() => { const m = document.querySelector('main'); m.scrollTop = (m.scrollHeight - m.clientHeight) * ${y}; })()`);
        await sleep(300);
        await shot(`review-${theme}-${width}-${i}`);
      }
    }
    await page.eval(`(() => { setTimeout(() => document.querySelector('button[data-choice="close"]').click(), 30); return true; })()`).catch(() => undefined);
    page.close();
    await sleep(800);
    await clearWebviewSize(ed);
  }
} catch (e) { note(`FAILED: ${e.message}`); await shot("failure").catch(() => undefined); process.exitCode = 1; } finally {
  writeFileSync(join(out, "plans-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
const broken = report.filter((r) => r.issues?.length > 0 || r.metrics?.sw > r.metrics?.cw);
if (broken.length > 0) { note(`FAILED layout: ${broken.map((r) => r.label).join(", ")}`); process.exitCode = 1; }
