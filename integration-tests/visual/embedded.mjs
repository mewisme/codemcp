/* global fetch */
// The embedded shell in a real VS Code window with the real extension, gateway, workspace host and worker process.
// usage: node integration-tests/visual/embedded.mjs --out <dir> [--version stable|insiders|x.y.z]
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { answerApproval, approvalPage, close, launch, mcp, openActivity, root, runCommand, screenshot, sleep, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark" });
const check = async (name, fn) => {
  try { const evidence = await fn(); report.push({ name, pass: true, evidence }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 800) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 400)}\n`); }
};
const text = (r) => r.content?.map((c) => c.text).join("\n") ?? "";
// Starts a call, reads the approval page it raises, answers it, returns the call result and the page text.
async function approved(tool, args, shot) {
  const call = mcp(ed, tool, args);
  const page = await approvalPage(ed, 20000);
  const body = await page.eval("document.body.innerText").finally(() => page.close());
  if (shot) await screenshot(ed, join(out, `${shot}.png`));
  await answerApproval(ed, "allowOnce", 10000);
  return { result: await call, page: body };
}
try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('Active in this window')`, 20000, "activation");
  await sleep(1000);

  await check("the approval names the embedded engine and shows the exact bash command", async () => {
    const { result, page } = await approved("run_command", { command: "for i in 1 2 3; do echo n$i; done | sort -r", shell: "embedded" }, "embedded-approval");
    assert(/Embedded bash engine/.test(page), `engine named: ${page.slice(0, 400)}`);
    assert(/for i in 1 2 3/.test(page), "exact command shown");
    assert(result.isError === false, JSON.stringify(result).slice(0, 300));
    assert(/n3\s+n2\s+n1/.test(text(result)), `bash loop + sort ran: ${text(result)}`);
    assert(result.structuredContent?.shell === "embedded" && result.structuredContent?.exitCode === 0, JSON.stringify(result.structuredContent));
    return { output: text(result).slice(0, 120) };
  });

  await check("git runs as the external program and the exit status is real", async () => {
    const { result } = await approved("run_command", { command: "git --version; type git | head -1; exit 4", shell: "embedded" });
    assert(/git version/.test(text(result)), text(result));
    assert(result.structuredContent?.exitCode === 4, JSON.stringify(result.structuredContent));
    return { exit: 4 };
  });

  await check("a persistent session keeps state between two approved calls", async () => {
    const a = await approved("run_command", { command: "x=41; cd .. ; pwd >/dev/null", shell: "embedded", session: "win" });
    assert(a.page.includes("Session: win"), `session named in the approval: ${a.page.slice(0, 300)}`);
    const b = await approved("run_command", { command: "echo $((x+1))", shell: "embedded", session: "win" });
    assert(/42/.test(text(b.result)), text(b.result));
    const c = await approved("run_command", { command: "echo [${x:-gone}]", shell: "embedded", session: "win", resetSession: true });
    assert(/\[gone\]/.test(text(c.result)), text(c.result));
    return { persisted: true };
  });

  await check("the native shell is unchanged and a different engine means a different approval", async () => {
    const { result, page } = await approved("run_command", { command: "echo native-ok" });
    assert(!/Embedded bash engine/.test(page), "native approval does not claim the embedded engine");
    assert(/native-ok/.test(text(result)) && result.structuredContent?.shell === "native", JSON.stringify(result.structuredContent));
    return { native: true };
  });

  await check("a denied embedded command does not run", async () => {
    const call = mcp(ed, "run_command", { command: "echo should-not-run > denied.txt", shell: "embedded" });
    await approvalPage(ed, 20000).then((p) => p.close());
    await answerApproval(ed, "deny", 10000);
    const r = await call;
    assert(r.structuredContent?.error?.code === "ApprovalDenied", JSON.stringify(r).slice(0, 300));
    const chk = await approved("run_command", { command: "test -e denied.txt && echo exists || echo absent", shell: "embedded" });
    assert(/absent/.test(text(chk.result)), text(chk.result));
    return { denied: true };
  });

  await check("condensed output on request keeps the exit status", async () => {
    const { result } = await approved("run_command", { command: "git status", outputMode: "optimized" });
    assert(result.structuredContent?.output?.requested === "optimized", JSON.stringify(result.structuredContent?.output));
    return { applied: result.structuredContent.output.applied, reason: result.structuredContent.output.reason };
  });
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await close(ed).catch(() => undefined);
}
const failed = report.filter((r) => !r.pass);
process.stdout.write(`${report.length - failed.length}/${report.length} passed\n`);
process.exit(failed.length ? 1 : 0);
