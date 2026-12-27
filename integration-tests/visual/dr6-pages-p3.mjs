/* global fetch */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clickTabClose, fill, openEditor, tabs, pressKey, withForm } from "./dr5-kit.mjs";
import { center, close, command, DIALOG, escape, LOCALE, openWindow, setWebviewSize, clearWebviewSize, sleep, start, step, pressAction, surfaceDialog, webviewRect, withCC, withSurface, evaluate } from "./dr6-kit.mjs";

process.env.CODEMCP_LOCAL_HTTP = "1";
process.env.CODEMCP_MCP_MODE = "direct";
const log = start("pages-p3");
const ed = await openWindow({});
const cc = (expr) => withCC(ed, (p) => p.eval(expr));
const run = async (title) => { await command(ed, `CodeMCP: ${title}`); await sleep(2000); };
const native = () => evaluate(ed, `(() => [...document.querySelectorAll('.quick-input-widget, .notification-toast, .monaco-dialog-box')].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.innerText.slice(0, 500)).join(' || '))()`);
const findEndpoint = (dir, depth = 0) => {
  const direct = join(dir, "mcp-endpoint.json");
  if (existsSync(direct)) return direct;
  if (depth > 2 || !existsSync(dir)) return undefined;
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) { const f = findEndpoint(join(dir, e.name), depth + 1); if (f) return f; }
  return undefined;
};
const rpc = async (name, args) => {
  const ep = JSON.parse(readFileSync(findEndpoint(join(ed.work, "state")), "utf8"));
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "qa", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  return res.text();
};
const openDialog = () => surfaceDialog(ed, "cc");

/** Multiline entry, hide/show keeps the text, then the dialog is measured at 640. */
async function multiline(name, lines) {
  const d = await openDialog();
  log.check(`${name}: dialog on the page`, !!d, { dialog: d, native: await native() });
  if (!d) return false;
  await cc(`(() => { const e = (${DIALOG}).querySelector('textarea'); e?.focus(); return !!e; })()`);
  await ed.cdp.send("Input.insertText", { text: lines });
  await sleep(500);
  const value = await cc(`(${DIALOG}).querySelector('textarea')?.value ?? null`);
  log.check(`${name}: multiline kept`, value === lines, value);
  await command(ed, "File: New Untitled Text File");
  await sleep(1500);
  await command(ed, "View: Close Editor");
  await sleep(2000);
  const back = await cc(`(${DIALOG})?.querySelector('textarea')?.value ?? null`).catch((e) => String(e));
  log.check(`${name}: text survives hiding the page`, back === lines, back);
  await setWebviewSize(ed, 640, 900);
  await sleep(700);
  await log.shot(ed, `${name}__${LOCALE}__640`, await webviewRect(ed));
  await clearWebviewSize(ed);
  return true;
}

try {
  await step(ed, log, "paste reply", async () => {
    const spawned = rpc("agent_spawn", { backend: "chatgpt-web", prompt: "qa paste reply" });
    await sleep(5000);
    log.note("approval buttons", await withSurface(ed, "approval", (p) => p.eval(`(() => { const all = [...document.querySelectorAll("button")]; const b = all.find((x) => /^(allow|approve|cho phép|phê duyệt|chấp thuận)/i.test(x.textContent.trim())); const names = all.map((x) => x.textContent.trim()); if (b) setTimeout(() => b.click(), 30); return names; })()`)).catch((e) => e.message));
    log.note("spawn", (await spawned).slice(0, 300));
    await center(ed, "agents");
    await run("Paste Reply from Chat");
    if (!await openDialog()) { await log.shot(ed, `paste-pick__${LOCALE}`); await ed.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }); await sleep(1500); }
    if (await multiline("paste-reply", "line one\nline two\n\nline four")) { await escape(ed); await sleep(800); }
  });

  await step(ed, log, "retry", async () => {
    await escape(ed);
    await run("Restart Gateway");
    log.note("restart confirm", await evaluate(ed, `(() => { const b = [...document.querySelectorAll(".monaco-dialog-box a.monaco-button, .monaco-dialog-box button")].find((e) => /restart|khởi động lại/i.test(e.textContent)); b?.click(); return b?.textContent; })()`));
    await sleep(12000);
    await log.shot(ed, `agents-after-restart__${LOCALE}`, await webviewRect(ed));
    await run("Start Chat Task Again as a New Conversation");
    if (!await openDialog()) { log.note("retry: native", await native()); await ed.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }); await sleep(1500); }
    if (await openDialog()) { await multiline("retry", "again one\nagain two"); await escape(ed); await sleep(800); }
    else log.note("retry: no resumable task reachable", await native());
  });

  await step(ed, log, "account dialog", async () => {
    await openEditor(ed, "profile");
    await fill(ed, "profile", "dr6acct");
    await pressKey(ed, "submit");
    await sleep(2000);
    const pick = () => withForm(ed, (p) => p.eval(`(() => { const d = document.querySelector("[role=dialog],[role=alertdialog]"); if (!d) return null; const r = [...d.querySelectorAll("[role=radio]")]; r[1]?.click(); setTimeout(() => [...d.querySelectorAll("button")].at(-1)?.click(), 200); return d.innerText; })()`));
    log.note("profile key choice", await pick());
    await log.shot(ed, `profile-after-save__${LOCALE}`);
    await sleep(2000);
    log.note("profile: tabs", await tabs(ed));
    if ((await tabs(ed)).length > 1) await clickTabClose(ed);
    await center(ed, "backends");
    await cc(`(() => { const b = [...document.querySelectorAll("[role=tab]")].find((e) => /endpoint/i.test(e.textContent)); for (const type of ["mousedown", "mouseup", "click"]) b?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return !!b; })()`);
    await sleep(1500);
    await log.shot(ed, `endpoints-page__${LOCALE}`, await webviewRect(ed));
    log.note("endpoint actions", await cc(`[...document.querySelectorAll("main button, main [data-key]")].map((e) => (e.dataset.key || "") + " " + e.textContent.trim().slice(0, 30)).slice(0, 40)`));
    await pressAction(ed, "backends.endpoint.addAccount").catch(async (e) => { log.note("account press", e.message); await cc(`(() => { const b = [...document.querySelectorAll("main button, main a")].find((x) => /add an account|thêm tài khoản/i.test(x.textContent)); if (b) setTimeout(() => b.click(), 30); return !!b; })()`); });
    await sleep(1500);
    const d = await openDialog();
    log.check("account: one dialog asks label and concurrency", !!d, { d, native: await native() });
    if (!d) return;
    const fields = await cc(`[...(${DIALOG}).querySelectorAll('input')].map((e) => ({ type: e.type, value: e.value }))`);
    log.check("account: two plain fields, no secret field", fields.length === 2 && fields.every((f) => f.type !== "password"), fields);
    await setWebviewSize(ed, 640, 900);
    await sleep(700);
    await log.shot(ed, `account-dialog__${LOCALE}__640`, await webviewRect(ed));
    await clearWebviewSize(ed);
    await escape(ed);
  });
} finally {
  await close(ed);
  log.done();
}
