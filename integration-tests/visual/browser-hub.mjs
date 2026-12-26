// The Browser hub and the live viewer in a REAL VS Code window with the real extension, gateway and a REAL Camoufox: the hub shows the
// program's true state; a profile is created, shared and deleted through the page's own dialogs (each destructive step asks first);
// a headless session opened by an MCP client is listed, watched in its own viewer tab (frames really drawn, take control refuses the
// agent, a click reaches the page, release control hands the browser back, the end of the session ends the view); a headed session
// shows the Focus window card. Writes a JSON report plus screenshots and exits non-zero on a failed check.
// Camoufox is provisioned by the extension's own Asset Manager from the pinned release unless a check says it could not be; the verified
// archive is kept in <repo>/.local/camoufox-cache (CODEMCP_ASSET_CACHE) so a second run does not download it again.
// usage: node integration-tests/visual/browser-hub.mjs --out <dir> [--version 1.149.1|insiders] [--wait-minutes 12] [--locale vi]
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, close, launch, mcp, navTo, openActivity, openTrigger, pageSession, pressText, root, runCommand, screenshot, sleep, vscodeExePath, waitFor, withCC } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
const waitMinutes = Number(arg("--wait-minutes", "12"));
const locale = arg("--locale", "en");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };

// A local site whose button changes the title; its geometry is in percent so a click at a fraction of the picture lands on it.
const site = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<!doctype html><title>start</title><body style='margin:0'><button style='position:fixed;left:10%;top:10%;width:30%;height:30%;font-size:40px' onclick='document.title=\"clicked\"'>go</button></body>");
});
await new Promise((ok) => site.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${site.address().port}/`;

const ed = await launch({
  vscodeExe: vscodeExePath(version),
  extensionDevelopmentPath: join(root, "extensions/codemcp"),
  width: 1440, height: 900, theme: "dark",
  // The window must be able to show a headed browser, so the host is not forced headless; private sessions start headless.
  settings: { "codemcp.language": locale, "codemcp.browser.privateMode": "headless", "codemcp.browser.allowPrivateNetwork": true },
});
const shot = (name) => screenshot(ed, join(out, `${name}.png`));
const check = async (name, fn) => {
  try { const evidence = await fn(); report.push({ name, pass: true, evidence }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 700) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 400)}\n`); await shot(`fail-${report.length}`).catch(() => undefined); }
};
const skip = (name, why) => { report.push({ name, pass: false, skipped: true, evidence: `SKIPPED: ${why}` }); process.stdout.write(`SKIPPED ${name}: ${why}\n`); };

const text = () => withCC(ed, (p) => p.eval(`document.querySelector("main").innerText`));
const until = async (fn, ms, what) => { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn().catch((e) => e); if (last === true) return; await sleep(500); } throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`); };
// Every navigation entry of the header: the direct tabs plus what each group menu lists.
const navKeys = () => withCC(ed, async (p) => {
  const read = () => p.eval(`[...document.querySelectorAll('[data-key^="nav:"]')].map((e) => e.dataset.key)`);
  const keys = new Set(await read());
  for (const g of await p.eval(`[...document.querySelectorAll('[data-key^="group:"]')].map((e) => e.dataset.key)`)) {
    await openTrigger(p, `[data-key="${g}"]`);
    await sleep(300);
    for (const k of await read()) keys.add(k);
    await p.eval(`(() => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true; })()`);
    await sleep(200);
  }
  return [...keys];
});
// Radix tabs activate on a real pointer press, not on element.click(): press the tab with real mouse events at its centre.
const tab = async (label) => {
  await withCC(ed, async (p) => {
    const r = await p.eval(`(() => { const b = [...document.querySelectorAll("main [role=tab]")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(label)})); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!r) throw new Error(`no tab "${label}"`);
    for (const [type, extra] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]]) await p.cdp.send("Input.dispatchMouseEvent", { type, ...r, ...extra });
  });
  await sleep(1200);
};
// A form control by its data-key, with real pointer events (Radix toggles and tabs ignore element.click()).
const clickKey = (key) => withCC(ed, async (p) => {
  const r = await p.eval(`(() => { const b = document.querySelector('[data-key="${key}"]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!r) throw new Error(`no control ${key}`);
  for (const [type, extra] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]]) await p.cdp.send("Input.dispatchMouseEvent", { type, ...r, ...extra });
});
const press = (label, scope) => withCC(ed, async (p) => { const ok = await pressText(p, label, scope); if (!ok) throw new Error(`no enabled "${label}" control`); });

// ---- the page's own dialogs (confirmation, typed value, list) ---------------------------------------------------------------
const dialog = (p) => p.eval(`(() => { const d = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0); return d ? d.innerText : null; })()`);
async function dialogText() { for (let i = 0; i < 160; i++) { const t = await withCC(ed, dialog); if (t) return t; await sleep(250); } const seen = await withCC(ed, (p) => p.eval(`document.body.innerText.slice(-500)`)); throw new Error(`no dialog opened; notices on the page: ${seen}`); }
const answerConfirm = (button) => withCC(ed, async (p) => { const ok = await p.eval(`(() => { const d = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0); const b = d && [...d.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(button)})); if (!b) return false; b.click(); return true; })()`); if (!ok) throw new Error(`no "${button}" button in the dialog`); });
const typeInDialog = (value) => withCC(ed, async (p) => { await p.eval(`(() => { const i = document.querySelector('[role=dialog] input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event("input", { bubbles: true })); })()`); await sleep(200); const ok = await p.eval(`(() => { const d = document.querySelector('[role=dialog]'); const b = [...d.querySelectorAll('button')].filter((x) => !x.disabled).pop(); b.click(); return true; })()`); assert(ok, "no confirm button"); });
// A choice dialog: picking a radio row sends nothing until Apply.
const chooseOption = (label) => withCC(ed, async (p) => { const ok = await p.eval(`(async () => { const d = document.querySelector('[role=dialog]'); const row = [...(d?.querySelectorAll('label') ?? [])].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})); if (!row) return false; row.click(); await new Promise((r) => setTimeout(r, 200)); const apply = [...d.querySelectorAll('button')].filter((x) => !x.disabled).pop(); apply.click(); return true; })()`); if (!ok) throw new Error(`no option "${label}"`); });
const noDialog = () => until(async () => (await withCC(ed, dialog)) === null, 8000, "the dialog to close");

// ---- the MCP client -----------------------------------------------------------------------------------------------------------
async function approved(tool, args) {
  const call = mcp(ed, tool, args);
  await answerApproval(ed, "allowOnce", 30000);
  return call;
}
const expectOk = (r, what) => assert(r && r.isError === false, `${what}: ${JSON.stringify(r)?.slice(0, 400)}`);

// ---- the viewer tab ------------------------------------------------------------------------------------------------------------
const viewer = async (ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await pageSession(ed, undefined, `!!document.querySelector('canvas') || /live view|window of its own|Connecting/i.test(document.body.innerText)`).catch(() => undefined); if (v) return v; await sleep(300); } throw new Error("no viewer tab opened"); };
const canvasState = (v) => v.eval(`(() => { const c = document.querySelector('canvas'); if (!c || c.width === 0) return { drawn: false }; const g = c.getContext('2d'); const d = g.getImageData(0, 0, c.width, c.height).data; const seen = new Set(); for (let i = 0; i < d.length; i += 4 * 97) seen.add(d[i] + "," + d[i + 1] + "," + d[i + 2]); const r = c.getBoundingClientRect(); return { drawn: true, w: c.width, h: c.height, colours: seen.size, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }; })()`);
const viewerText = (v) => v.eval(`document.body.innerText`);
const clickAt = async (v, fx, fy) => {
  const s = await canvasState(v);
  const x = s.rect.x + s.rect.width * fx;
  const y = s.rect.y + s.rect.height * fy;
  for (const [type, extra] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]]) { await v.cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra }); await sleep(120); }
};

// A hidden webview is destroyed (the viewer and the Control Center keep no hidden state), so after another tab was in front the page is revealed again first.
const backToCC = async () => { await runCommand(ed, "CodeMCP: Open Control Center"); await sleep(2500); };
let ready = false;
try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('CodeMCP: active here') || document.body.innerText.includes('Hoạt động')`, 30000, "activation");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(2500);
  await navTo(ed, "browser");

  await check("the Browser page keeps its place in the navigation and shows Overview, Profiles, Sessions and Settings tabs", async () => {
    const nav = await navKeys();
    assert(nav.includes("nav:browser"), `the Browser page is in the navigation: ${nav}`);
    assert(!nav.some((k) => /browser.?profiles/i.test(k)), "no second Browser Profiles page");
    const t = await withCC(ed, (p) => p.eval(`[...document.querySelectorAll('main [role=tab]')].map((e) => e.textContent.trim())`));
    if (locale === "en") assert(["Overview", "Profiles", "Sessions", "Settings"].every((x) => t.some((y) => y.startsWith(x))), `tabs: ${t}`);
    else assert(t.length === 4, `four tabs: ${t}`);
    await shot("01-overview");
    return { tabs: t };
  });

  await check(`Camoufox becomes ready (the extension's Asset Manager installs it; up to ${waitMinutes} minutes)`, async () => {
    await until(async () => { const t = await text(); return (/Camoufox is ready|Camoufox đã sẵn sàng/.test(t)) && /\d+\.\d+[^\n]*(by default|mặc định)/.test(t); }, waitMinutes * 60_000, "Camoufox to be ready");
    ready = true;
    await shot("02-overview-ready");
    return (await text()).slice(0, 300);
  });

  if (!ready) {
    skip("profiles, sessions and the viewer against a real Camoufox", "Camoufox did not become ready on this machine, so nothing real can be shown");
  } else {
    await check("a profile is created, shared and deleted through the page dialogs, and each destructive step asks first", async () => {
      await tab(locale === "en" ? "Profiles" : "Hồ sơ");
      await press(locale === "en" ? "Create a profile" : "Tạo hồ sơ");
      await dialogText();
      await typeInDialog("Hub QA");
      await until(async () => /Headless|Không cửa sổ/.test((await withCC(ed, dialog)) ?? ""), 8000, "the mode question");
      await chooseOption(locale === "en" ? "Headless" : "Không cửa sổ");
      await noDialog();
      await until(async () => /Hub QA/.test(await text()), 15000, "the profile in the list");
      await shot("03-profile-created");
      await sleep(1500); // a press during a redraw is lost
      // Give a caller access by typing its id.
      await press(locale === "en" ? "Give a caller access" : "Cấp quyền");
      await dialogText();
      await withCC(ed, (p) => p.eval(`(async () => { const d = document.querySelector('[role=dialog]'); [...d.querySelectorAll('label')].pop().click(); await new Promise((r) => setTimeout(r, 200)); [...d.querySelectorAll('button')].filter((x) => !x.disabled).pop().click(); })()`));
      await dialogText();
      await typeInDialog("hub-qa-caller");
      await until(async () => /hub-qa-caller/.test(await text()), 15000, "the grant in the table");
      // Taking access away asks first; Cancel changes nothing.
      await sleep(1500); // the page redraws once more after the grant
      await press(locale === "en" ? "Take access away" : "Thu hồi");
      await sleep(1500);
      await shot("03b-revoke-asked");
      const ask = await dialogText();
      assert(/hub-qa-caller|access|quyền/i.test(ask), `the question names what happens: ${ask}`);
      await answerConfirm(locale === "en" ? "Cancel" : "Hủy");
      await noDialog();
      assert(/hub-qa-caller/.test(await text()), "Cancel left the grant");
      await press(locale === "en" ? "Take access away" : "Thu hồi");
      await dialogText();
      await answerConfirm(locale === "en" ? "Take access away" : "Thu hồi");
      await until(async () => !/hub-qa-caller/.test(await text()), 15000, "the grant to be gone");
      // Deleting asks first and says it cannot be undone.
      // The page redraws once more after a change; a press that lands during that redraw is lost, so let it settle.
      await sleep(1500);
      await press(locale === "en" ? "Delete the profile" : "Xóa hồ sơ");
      const del = await dialogText();
      assert(/cannot be undone|không thể hoàn tác/i.test(del), `the deletion names the loss: ${del}`);
      await answerConfirm(locale === "en" ? "Delete profile" : "Xóa hồ sơ");
      await until(async () => !/Hub QA/.test(await text()), 15000, "the profile to be gone");
      return { asked: del.slice(0, 160) };
    });

    let sid;
    await check("a headless session opened by an MCP client is listed with its mode, owner and tabs", async () => {
      const opened = await approved("browser_open", { url: base });
      expectOk(opened, "browser_open");
      sid = opened.structuredContent.sessionId;
      assert(opened.structuredContent.headless === true, "a private session starts headless");
      await tab(locale === "en" ? "Sessions" : "Phiên");
      await until(async () => (await text()).includes(sid), 15000, "the session in the list");
      const t = await text();
      assert(/Headless|Không cửa sổ/.test(t), `its mode is shown: ${t.slice(0, 300)}`);
      await shot("04-sessions");
      return { sid };
    });

    let v;
    await check("the viewer opens in its own tab and really draws the page", async () => {
      await press(locale === "en" ? "Open the viewer" : "Mở chế độ xem");
      v = await viewer();
      await until(async () => (await canvasState(v)).drawn === true && (await canvasState(v)).colours > 1, 30000, "a drawn frame");
      const s = await canvasState(v);
      await shot("05-viewer");
      return { frame: `${s.w}x${s.h}`, colours: s.colours };
    });

    await check("taking control refuses the agent, a click reaches the page, releasing control hands the browser back", async () => {
      await v.eval(`(() => { [...document.querySelectorAll('button')].find((b) => /Take control|Giành quyền/.test(b.textContent)).click(); })()`);
      await until(async () => /You have control|Bạn đang điều khiển/.test(await viewerText(v)), 15000, "control to be taken");
      const refused = await mcp(ed, "browser_snapshot", { sessionId: sid });
      assert(refused.isError === true, `the agent is refused while a person controls: ${JSON.stringify(refused).slice(0, 300)}`);
      await clickAt(v, 0.25, 0.25);
      await sleep(600);
      await v.eval(`(() => { [...document.querySelectorAll('button')].find((b) => /Release control|Trả quyền/.test(b.textContent)).click(); })()`);
      await until(async () => /You are watching|Bạn đang xem/.test(await viewerText(v)), 15000, "control to be released");
      const title = await approved("browser_evaluate", { sessionId: sid, expression: "document.title" });
      expectOk(title, "browser_evaluate");
      assert(title.structuredContent.value === "clicked", `the click reached the page: ${JSON.stringify(title.structuredContent)}`);
      return { title: title.structuredContent.value };
    });

    await check("closing the session ends the view and the tab says why", async () => {
      v = await viewer(); // the approval tab hid the viewer; it reloaded and asked for a fresh stream
      await until(async () => (await canvasState(v)).drawn === true, 30000, "the reloaded viewer to draw again");
      const closed = await mcp(ed, "browser_close", { sessionId: sid });
      expectOk(closed, "browser_close");
      await until(async () => /session ended|phiên trình duyệt đã kết thúc/i.test(await viewerText(v)), 20000, "the view to end");
      await shot("06-viewer-ended");
      v.close();
      return {};
    });

    await check("a session with a window shows the Focus window card instead of a stream, and the page closes it after asking", async () => {
      await backToCC();
      assert(!/\/9j\//.test(await text()), "no picture data in the Control Center");
      // The mode of private sessions is a setting of the Browser page: choose "with a window" there and save.
      await tab(locale === "en" ? "Settings" : "Cài đặt");
      await clickKey("field:settings.camoufox:browser.privateMode:headed");
      await sleep(500);
      await clickKey("save:settings.camoufox");
      await sleep(1500);
      const opened = await approved("browser_open", { url: base });
      expectOk(opened, "browser_open");
      assert(opened.structuredContent.headless === false, `the private session starts with a window: ${JSON.stringify(opened.structuredContent)}`);
      const id = opened.structuredContent.sessionId;
      await backToCC();
      await tab(locale === "en" ? "Sessions" : "Phiên");
      await until(async () => (await text()).includes(id), 15000, "the headed session");
      await press(locale === "en" ? "Show the window" : "Hiện cửa sổ");
      const w = await viewer();
      await until(async () => /window of its own|cửa sổ riêng/.test(await viewerText(w)), 20000, "the Focus window card");
      assert((await canvasState(w)).drawn === false, "no stream for a headed session");
      await w.eval(`(() => { [...document.querySelectorAll('button')].find((b) => /Focus window|Đưa cửa sổ/.test(b.textContent)).click(); })()`);
      await sleep(800);
      await shot("07-headed-viewer");
      w.close();
      await backToCC();
      await tab(locale === "en" ? "Sessions" : "Phiên");
      await press(locale === "en" ? "Close the session" : "Đóng phiên");
      const ask = await dialogText();
      assert(/lost|mất/i.test(ask), `closing says what is lost: ${ask}`);
      await answerConfirm(locale === "en" ? "Close session" : "Đóng phiên");
      await until(async () => !(await text()).includes(id), 20000, "the session to be gone");
      return { asked: ask.slice(0, 160) };
    });

    await check("Settings is a form of cards: the private-session mode, the network switch, the gateway limits, and no switch-engine button", async () => {
      await backToCC();
      await tab(locale === "en" ? "Settings" : "Cài đặt");
      const t = await text();
      assert(/\b8\b/.test(t) && /\b10\b/.test(t), `limits: ${t.slice(0, 400)}`);
      const rows = await withCC(ed, (p) => p.eval(`["browser.privateMode", "browser.allowPrivateNetwork"].map((id) => !!document.querySelector('main [data-field="' + id + '"]'))`));
      assert(rows.every(Boolean), `form rows: ${JSON.stringify(rows)}`);
      assert(!/Use Camoufox|Dùng Camoufox/.test(t), "a switch-engine button is still shown");
      await shot("08-settings");
      return {};
    });
  }
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await close(ed).catch(() => undefined);
  site.close();
}
// A SKIPPED check is not a pass: the report says so and the run is not green.
const failed = report.filter((r) => !r.pass);
process.stdout.write(`\n${report.length - failed.length}/${report.length} checks passed${failed.length ? `, ${failed.length} not green (${failed.map((f) => f.name.slice(0, 40)).join("; ")})` : ""}\n`);
process.exit(failed.length ? 1 : 0);

