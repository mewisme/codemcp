// OAuth consent in a real VS Code window with the real extension, gateway and workspace host. A generic MCP client (dynamic client
// registration + PKCE, exactly what a connector does) asks the gateway's OAuth origin for access; the owner's decision is made on
// the consent page the editor opens: directly (no Quick Pick, no toast), with the scopes as a checklist, closing denies, and two
// clients at once are queued one page at a time. The origin is the gateway's development loopback origin, enabled by the settings
// file the gateway reads at start-up (a plain-http issuer is never published through a tunnel).
// usage: node integration-tests/visual/oauth.mjs --out <dir> [--version 1.149.1|stable|insiders]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { oauthClient, oauthSeed, freePort } from "./oauth-client.mjs";
import { close, evaluate, key, launch, openActivity, pageSession, promptSurfaces, root, runCommand, screenshot, sleep, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };

const PORT = await freePort();
const ORIGIN = `http://127.0.0.1:${PORT}`;

const ed = await launch({
  vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark",
  seed: oauthSeed(ORIGIN, PORT),
});
const shot = (name) => screenshot(ed, join(out, `${name}.png`));
const check = async (name, fn) => {
  try { report.push({ name, pass: true, evidence: await fn() }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 600) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 400)}\n`); await shot(`fail-${report.length}`).catch(() => undefined); }
};

const { discover, authorize, callTool } = oauthClient(ORIGIN);

// ---- the window ---------------------------------------------------------------------------------------------------------
const consentPage = async (ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const wv = await pageSession(ed, "does not sign you in").catch(() => undefined); if (wv) return wv; await sleep(250); }
  throw new Error("no consent page opened");
};
const tabs = () => evaluate(ed, `[...document.querySelectorAll('.editor-group-container .tab')].map((t) => t.getAttribute('aria-label') || '')`);
const consentTabs = async () => (await tabs()).filter((l) => /CodeMCP OAuth connection/.test(l));
const pageEval = async (expr) => { const wv = await consentPage(); try { return await wv.eval(expr); } finally { wv.close(); } };
const press = (choice) => pageEval(`(() => { const b = document.querySelector('button[data-choice="${choice}"]'); if (!b || b.disabled) return false; setTimeout(() => b.click(), 30); return true; })()`);
const closeActive = () => key(ed, "w", { ctrl: true, code: "KeyW", vk: 87 });
const noGhost = async () => { const s = await promptSurfaces(ed); assert(!s.quick && !s.toasts.some((t) => /connect|approve|review|deny|oauth/i.test(t)), `no Quick Pick and no toast: ${JSON.stringify(s)}`); };

try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('Active in this window')`, 20000, "activation");
  for (let i = 0; i < 60; i++) { try { await discover(); break; } catch { if (i === 59) throw new Error("the OAuth origin never came up"); await sleep(500); } }

  await check("a request opens the consent page directly: no toast, no Quick Pick, every offered scope listed, only the requested one ticked, Control not ticked", async () => {
    const c = await authorize("Visual Reader", "read");
    const text = await pageEval("document.body.innerText");
    await noGhost();
    assert(/Visual Reader wants to connect to this workspace/.test(text), `the client is named: ${text.slice(0, 200)}`);
    assert(/does not sign you in to any website/.test(text), "it says this is not a website sign-in");
    assert(/127\.0\.0\.1/.test(text), "the redirect host is shown");
    const boxes = await pageEval("[...document.querySelectorAll('[role=checkbox][data-scope]')].map((b) => ({ scope: b.dataset.scope, checked: b.getAttribute('aria-checked') === 'true', disabled: b.disabled }))");
    assert(boxes.length >= 3, `all offered scopes are listed: ${JSON.stringify(boxes)}`);
    assert(boxes.filter((b) => b.checked).map((b) => b.scope).join() === "read", `only the requested scope is ticked: ${JSON.stringify(boxes)}`);
    assert(boxes.some((b) => b.scope === "control" && !b.checked), "Control is offered and not ticked");
    assert(await pageEval("document.activeElement && document.activeElement.dataset.choice") === "deny", "Deny has the focus");
    await shot("oauth-consent-dark-1440");
    // a message from outside the page decides nothing
    await evaluate(ed, "window.postMessage({ type: 'decide', choice: 'approve', scopes: ['control'] }, '*')");
    await sleep(1200);
    assert((await consentTabs()).length === 1, "a forged message did not close or decide the consent");
    // Approve exactly what is ticked: the token carries that scope and nothing else.
    assert(await press("approve"), "Approve is enabled");
    const loc = await c.outcome();
    assert(loc?.searchParams.get("code"), `a code came back: ${loc}`);
    assert(loc.searchParams.get("state") === c.state, "the state is echoed");
    const tok = await c.token(loc.searchParams.get("code"));
    assert(tok.access_token && tok.scope === "read", `the token has exactly the approved scope: ${JSON.stringify({ scope: tok.scope })}`);
    const read = await callTool(tok.access_token, "workspace_info", {});
    assert(read.status === 200, `a read call works: ${read.status} ${read.body}`);
    const write = await callTool(tok.access_token, "write_file", { path: "oauth-should-not-exist.txt", content: "x" });
    assert(write.status === 403 || write.status === 401 || /insufficient|scope|forbidden/i.test(write.body), `a write with a read-only token is refused: ${write.status} ${write.www ?? ""} ${write.body}`);
    return { scope: tok.scope };
  });

  await check("Control ticks and locks every other permission; Approve then grants every offered scope, including ones the client did not ask for", async () => {
    const c = await authorize("Visual Control", "read");
    await consentPage().then((w) => w.close());
    await pageEval("document.querySelector('[role=checkbox][data-scope=control]').click()");
    const boxes = await pageEval("[...document.querySelectorAll('[role=checkbox][data-scope]')].map((b) => ({ scope: b.dataset.scope, checked: b.getAttribute('aria-checked') === 'true', disabled: b.disabled }))");
    assert(boxes.every((b) => b.checked) && boxes.filter((b) => b.scope !== "control").every((b) => b.disabled), `Control selects all and locks the rest: ${JSON.stringify(boxes)}`);
    await shot("oauth-consent-control-dark-1440");
    assert(await press("approve"), "Approve is enabled");
    const loc = await c.outcome();
    assert(loc?.searchParams.get("code"), `approved: ${loc}`);
    const tok = await c.token(loc.searchParams.get("code"));
    const granted = String(tok.scope ?? "").split(" ").sort().join();
    assert(granted === boxes.map((b) => b.scope).sort().join(), `the token carries every offered scope: ${granted}`);
    assert((await consentTabs()).length === 0, "the page closed with the answer");
    return { scope: tok.scope };
  });

  await check("closing the consent tab denies, and nothing hangs", async () => {
    const c = await authorize("Visual Closer", "read");
    await consentPage().then((w) => w.close());
    await sleep(500);
    await closeActive();
    const loc = await c.outcome(15000);
    assert(loc?.searchParams.get("error") === "access_denied", `closing denied: ${loc}`);
    assert((await consentTabs()).length === 0, "no consent tab is left");
    return { denied: true };
  });

  await check("two clients at once: one page at a time, each answer reaches only its own client, the second opens after the first is answered", async () => {
    const a = await authorize("Visual First", "read");
    await consentPage().then((w) => w.close());
    const b = await authorize("Visual Second", "read");
    await sleep(2500);
    const first = await consentTabs();
    assert(first.length === 1 && /Visual First/.test(await pageEval("document.body.innerText")), `only the first client's page is open: ${JSON.stringify(first)}`);
    assert(await press("deny"), "deny the first");
    const la = await a.outcome();
    assert(la?.searchParams.get("error") === "access_denied", "the first was denied");
    for (let i = 0; i < 40 && (await consentTabs()).length === 0; i++) await sleep(250);
    const second = await consentTabs();
    assert(second.length === 1 && /Visual Second/.test(await pageEval("document.body.innerText")), `the second client's page opened after: ${JSON.stringify(second)}`);
    await shot("oauth-consent-queued-dark-1440");
    assert(await press("approve"), "approve the second");
    const lb = await b.outcome();
    assert(lb?.searchParams.get("code") && !lb.searchParams.get("error"), `the second was approved: ${lb}`);
    return { order: "first denied, second approved" };
  });

  await check("a consent request that nobody answers is denied when its owner window releases the workspace (no hanging authorization)", async () => {
    const c = await authorize("Visual Orphan", "read");
    await consentPage().then((w) => w.close());
    await runCommand(ed, "CodeMCP: Deactivate");
    await waitFor(ed, `!document.body.innerText.includes('Active in this window')`, 20000, "the workspace to be released");
    const loc = await c.outcome(20000);
    assert(loc?.searchParams.get("error") && !loc.searchParams.has("code"), `the pending request was denied: ${loc}`);
    assert((await consentTabs()).length === 0, "its page is gone");
    return { error: loc.searchParams.get("error") };
  });
} finally {
  writeFileSync(join(out, "oauth-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
process.exit(report.every((r) => r.pass) ? 0 : 1);
