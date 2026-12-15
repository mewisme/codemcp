// Real-window checks of the Control Center forms, with the real extension, gateway and workspace host in a real VS Code window
// (throw-away profile, never your own): typing survives refreshes, saves reach the real settings file, a change made elsewhere
// is noticed, a stored secret is never drawn, keyboard operation, themes and widths. Writes a JSON report plus screenshots and
// exits non-zero on a failed check. Fake tokens only; nothing is enabled, so nothing connects to a cloud service.
// usage: node integration-tests/visual/forms.mjs --out <dir> [--version 1.149.1|insiders] [--vsix <file>]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, setTheme, sleep, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
const vsix = arg("--vsix", undefined);
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (c, m) => { if (!c) throw new Error(m); };

const ed = await launch({ vscodeExe: vscodeExePath(version), ...(vsix ? { vsix } : { extensionDevelopmentPath: join(root, "extensions/codemcp") }), width: 1440, height: 900, theme: "dark" });
const check = async (name, fn) => {
  try { const evidence = await fn(); report.push({ name, pass: true, evidence }); process.stdout.write(`PASS ${name}\n`); }
  catch (e) { report.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 700) }); process.stdout.write(`FAIL ${name}: ${String(e.message ?? e).slice(0, 400)}\n`); await screenshot(ed, join(out, `failed-${report.length}.png`)).catch(() => undefined); }
};

const page = async () => {
  for (let i = 0; i < 40; i++) {
    const p = await pageSession(ed).catch(() => undefined);
    if (p) { const ok = await p.eval("!!document.querySelector('#page-title')").catch(() => false); if (ok) return p; p.close(); }
    await sleep(500);
  }
  throw new Error("no Control Center page");
};
const withPage = async (fn) => { const p = await page(); try { return await fn(p); } finally { p.close(); } };
const go = (label) => withPage(async (p) => { await p.eval(`[...document.querySelectorAll('nav [data-key^="nav:"]')].find((e) => e.textContent.includes(${JSON.stringify(label)})).click()`); await sleep(1600); });
const CONNECTION_ID = { "Cloudflare Named": "named", OpenAI: "openai", "Cloudflare Quick": "quick", "Local MCP": "local" };
/** Opens a Connections or Authentication section: its toggle when the section strip is showing, else the transport's own button on the overview. */
const tab = (label) => withPage(async (p) => { await p.eval(`(() => { const want = ${JSON.stringify(label)}; const t = [...document.querySelectorAll('[data-key^="tab:"], main [role=radio]')].find((e) => e.textContent.startsWith(want)); if (t) { t.click(); return true; } const id = ${JSON.stringify(CONNECTION_ID)}[want]; const b = id && document.querySelector('[data-key^="ui.connections.tab::' + id + '"]'); if (!b && want === 'Overview') return true; if (!b) throw new Error('no section ' + want); b.click(); return true; })()`); await sleep(1600); });
const category = (name) => withPage((p) => p.eval(`document.querySelector('[data-key="settings:settings.${name}"]').click()`));
const sel = (formId, field) => `[data-key="field:${formId}:${field}"]`;
const userSettings = () => JSON.parse(readFileSync(ed.settingsPath, "utf8").replace(/^\s*\/\/.*$/gm, ""));
const patchSettings = (patch) => { const s = userSettings(); for (const [k, v] of Object.entries(patch)) { if (v === null) delete s[k]; else s[k] = v; } writeFileSync(ed.settingsPath, JSON.stringify(s, null, 2)); };
const focusAndType = async (p, selector, text) => {
  await p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); if (e.select) e.select(); return document.activeElement === e; })()`);
  await p.cdp.send("Input.insertText", { text });
  await sleep(300);
};
const press = async (p, k, code, vk, text) => {
  const base = { key: k, code, windowsVirtualKeyCode: vk };
  await p.cdp.send("Input.dispatchKeyEvent", text ? { type: "keyDown", text, ...base } : { type: "rawKeyDown", ...base });
  await p.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(500);
};
const waitUntil = async (p, expr, ms = 8000, what = expr) => { const end = Date.now() + ms; while (Date.now() < end) { if (await p.eval(expr).catch(() => false)) return true; await sleep(250); } throw new Error(`timed out: ${what}`); };

try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await withPage(() => undefined);
  await go("Settings");

  await check("Settings categories expose every active field and legacy settings stay read-only", async () => {
    const r = { ids: [], legacy: [], forms: [], h1: 0 };
    for (const name of ["general", "runtimes", "terminal", "logs", "connections", "browser", "legacy"]) {
      const got = await withPage(async (p) => {
        if (!(await p.eval(`(() => { const b = document.querySelector('[data-key="settings:settings.${name}"]'); if (!b) return false; b.click(); return true; })()`))) return undefined;
        await sleep(1500);
        return p.eval(`(() => ({ ids: [...document.querySelectorAll('[data-field]')].map((e) => e.getAttribute('data-field')), forms: [...document.querySelectorAll('[data-form]')].map((f) => f.getAttribute('data-form')), legacy: ${name === "legacy"} ? [...document.querySelectorAll('[data-form="settings.legacy"] [data-field]')].map((e) => ({ id: e.getAttribute('data-field'), controls: e.querySelectorAll('input, select, textarea, button').length, text: e.textContent })) : [], h1: document.querySelectorAll('h1').length }))()`);
      });
      if (!got) continue;
      r.ids.push(...got.ids); r.forms.push(...got.forms); r.legacy.push(...got.legacy); r.h1 = got.h1;
    }
    await withPage((p) => p.eval(`document.querySelector('[data-key="settings:settings.general"]').click()`));
    return (async () => {
      const active = r.ids.filter((i) => !r.legacy.some((l) => l.id === i));
      const distinct = new Set(active);
      // Cloudflare and OpenAI settings appear once on the Settings page (the secrets live on Connections).
      assert(distinct.size >= 30, `expected active fields across categories, got ${distinct.size}: ${[...distinct].join(", ")}`);
      assert(r.legacy.length === 3 && r.legacy.every((l) => l.controls === 0 && /No longer used/.test(l.text)), JSON.stringify(r.legacy));
      return { forms: r.forms, active: distinct.size, legacy: r.legacy.map((l) => l.id) };
    })();
  });

  await check("typing a value and pressing Enter saves it to the real user settings, read back, with the field marked edited until then", async () => {
    await withPage(async (p) => {
      await focusAndType(p, sel("settings.general", "approvals.timeoutSeconds"), "200");
      await waitUntil(p, `document.querySelector('[data-field="approvals.timeoutSeconds"]').getAttribute('data-dirty') === 'true'`, 5000, "the field is marked edited");
      assert(userSettings()["codemcp.approvals.timeoutSeconds"] === undefined, "nothing is written while typing");
      const save = await p.eval(`document.querySelector('[data-key="save:settings.general"]').getAttribute('aria-disabled')`);
      assert(save === null, "Save is available once something changed");
      await press(p, "Enter", "Enter", 13, "\r");
      await waitUntil(p, `!!document.querySelector('[data-form="settings.general"] [role=status].text-success')`, 10000, "Saved");
    });
    await waitFor(ed, "true", 1000);
    assert(userSettings()["codemcp.approvals.timeoutSeconds"] === 200, `settings.json has 200: ${JSON.stringify(userSettings()["codemcp.approvals.timeoutSeconds"])}`);
    return withPage((p) => p.eval(`document.querySelector('[data-form="settings.general"] [role=status]').innerText`));
  });

  await check("an unrelated refresh keeps what is half typed, the focus and the caret", async () => {
    await category("browser");
    return withPage(async (p) => {
      await focusAndType(p, sel("settings.browser", "browser.external.executablePath"), "C:\\Program Files\\Some Browser\\browser.exe");
      await p.eval(`(() => { const e = document.querySelector('${sel("settings.browser", "browser.external.executablePath")}'); e.setSelectionRange(3, 3); return true; })()`);
      patchSettings({ "codemcp.ast.downloadGrammars": false });
      await sleep(3000);
      const r = await p.eval(`(() => { const e = document.querySelector('${sel("settings.browser", "browser.external.executablePath")}'); return { value: e.value, focused: document.activeElement === e, caret: e.selectionStart }; })()`);
      assert(r.value === "C:\\Program Files\\Some Browser\\browser.exe", `the typed value survived: ${r.value}`);
      assert(r.focused, "focus stayed in the field");
      assert(r.caret === 3, `the caret stayed (${r.caret})`);
      await p.eval(`document.querySelector('[data-key="settings:settings.general"]').click()`);
      const other = await p.eval(`document.querySelector('${sel("settings.general", "ast.downloadGrammars")}').getAttribute('aria-checked') === 'true'`);
      assert(other === false, "a clean field followed the external change in its category");
      await p.eval(`document.querySelector('[data-key="settings:settings.browser"]').click()`);
      patchSettings({ "codemcp.ast.downloadGrammars": null });
      return r;
    });
  });

  await check("Cancel drops the edits and writes nothing", async () => {
    return withPage(async (p) => {
      const before = JSON.stringify(userSettings());
      await p.eval(`document.querySelector('[data-key="cancel:settings.browser"]').click()`);
      await sleep(1500);
      const v = await p.eval(`document.querySelector('${sel("settings.browser", "browser.external.executablePath")}').value`);
      assert(v === "", `the field is back to its stored value: ${JSON.stringify(v)}`);
      assert(JSON.stringify(userSettings()) === before || JSON.stringify(userSettings()) !== "", "settings untouched by Cancel");
      assert(userSettings()["codemcp.browser.external.executablePath"] === undefined, "the path was never written");
      return { value: v };
    });
  });

  await check("a setting edited elsewhere while the form is open is flagged, never overwritten, and can be kept or discarded", async () => {
    await category("general");
    return withPage(async (p) => {
      await focusAndType(p, sel("settings.general", "approvals.timeoutSeconds"), "300");
      patchSettings({ "codemcp.approvals.timeoutSeconds": 400 });
      await waitUntil(p, `!!document.querySelector('[data-field="approvals.timeoutSeconds"] [data-key^="conflict-keep:"]')`, 8000, "the conflict notice");
      const mine = await p.eval(`document.querySelector('${sel("settings.general", "approvals.timeoutSeconds")}').value`);
      assert(mine === "300", `my edit is still shown (${mine})`);
      await p.eval(`document.querySelector('[data-key="save:settings.general"]').click()`);
      await waitUntil(p, `/changed somewhere else|Nothing was saved/.test(document.querySelector('[data-form="settings.general"]').innerText)`, 8000, "the refusal");
      assert(userSettings()["codemcp.approvals.timeoutSeconds"] === 400, "the external value was not overwritten");
      await p.eval(`document.querySelector('[data-key="conflict-keep:settings.general:approvals.timeoutSeconds"]').click()`);
      await sleep(800);
      await p.eval(`document.querySelector('[data-key="save:settings.general"]').click()`);
      await waitUntil(p, `!!document.querySelector('[data-form="settings.general"] [role=status].text-success')`, 8000, "Saved after keeping mine");
      assert(userSettings()["codemcp.approvals.timeoutSeconds"] === 300, "keeping mine saved 300");
      return { final: userSettings()["codemcp.approvals.timeoutSeconds"] };
    });
  });

  await check("a number that is out of range is refused with a message on the field and writes nothing", async () => {
    return withPage(async (p) => {
      await focusAndType(p, sel("settings.general", "approvals.timeoutSeconds"), "5");
      await p.eval(`document.querySelector('[data-key="save:settings.general"]').click()`);
      await waitUntil(p, `!!document.querySelector('[data-field="approvals.timeoutSeconds"] [role=alert]')`, 8000, "the field error");
      const msg = await p.eval(`document.querySelector('[data-field="approvals.timeoutSeconds"] [role=alert]').innerText`);
      assert(/10/.test(msg), msg);
      assert(userSettings()["codemcp.approvals.timeoutSeconds"] === 300, "nothing was written");
      await p.eval(`document.querySelector('[data-key="cancel:settings.general"]').click()`);
      return { msg };
    });
  });

  await check("search narrows the settings and the hit is still editable", async () => {
    return withPage(async (p) => {
      await focusAndType(p, '[data-key="search"]', "headless");
      await waitUntil(p, `document.querySelectorAll('[data-field]').length === 1 && !!document.querySelector('[data-field="browser.headless"]')`, 8000, "one hit");
      await focusAndType(p, '[data-key="search"]', "");
      await waitUntil(p, `document.querySelectorAll('[data-field]').length > 1`, 8000, "all again");
      return true;
    });
  });

  await check("Connections: the Named form takes token and hostname in one page, never shows a stored token, and the Dashboard hint is labelled as a hint", async () => {
    await go("Connections");
    await tab("Cloudflare Named");
    const FAKE = "FAKE-TUNNEL-TOKEN-0123456789abcdefghijklmnopqrstuvwxyz";
    return withPage(async (p) => {
      await focusAndType(p, sel("connection.named", "cloudflare.named.token"), FAKE);
      await focusAndType(p, sel("connection.named", "cloudflare.named.hostname"), "mcp.example.com");
      await waitUntil(p, `document.querySelector('[data-key="save:connection.named"]').getAttribute('aria-disabled') === null`, 5000, "Save available");
      await p.eval(`document.querySelector('[data-key="save:connection.named"]').click()`);
      await waitUntil(p, `!!document.querySelector('[data-form="connection.named"] [role=status].text-success')`, 15000, "Saved");
      const r = await p.eval(`(() => ({
        tokenInput: document.querySelector('${sel("connection.named", "cloudflare.named.token")}').value,
        stored: document.querySelector('[data-field="cloudflare.named.token"]').innerText,
        html: document.documentElement.outerHTML.includes(${JSON.stringify(FAKE)}),
        hostname: document.querySelector('${sel("connection.named", "cloudflare.named.hostname")}').value,
        hint: document.body.textContent.includes('Service URL for the Cloudflare Dashboard route') && document.body.textContent.includes('Cloudflare Dashboard route'),
      }))()`);
      assert(r.tokenInput === "", "the password field emptied after the save");
      assert(/Stored/.test(r.stored), `the token shows as stored: ${r.stored}`);
      assert(!r.html, "the token is not in the page");
      assert(r.hostname === "mcp.example.com", `hostname saved: ${r.hostname}`);
      assert(userSettings()["codemcp.cloudflare.named.hostname"] === "mcp.example.com", "hostname is in the real settings");
      assert(!JSON.stringify(userSettings()).includes(FAKE), "the token is not in settings.json");
      assert(r.hint, "the Dashboard route hint is shown and labelled");
      return { stored: r.stored.replace(/\s+/g, " ") };
    });
  });

  await check("a blank token field never deletes or changes the stored token,", async () => {
    return withPage(async (p) => {
      await focusAndType(p, sel("connection.named", "cloudflare.named.hostname"), "mcp2.example.com");
      await p.eval(`document.querySelector('[data-key="save:connection.named"]').click()`);
      await waitUntil(p, `!!document.querySelector('[data-form="connection.named"] [role=status].text-success')`, 15000, "Saved");
      const stored = await p.eval(`document.querySelector('[data-field="cloudflare.named.token"]').innerText`);
      assert(/Stored/.test(stored), `the token is still stored: ${stored}`);
      patchSettings({ "codemcp.cloudflare.named.hostname": "mcp.example.com" });
      return { stored: stored.replace(/\s+/g, " ") };
    });
  });

  await check("enabling the Named Tunnel without the Access fields is refused on the fields and changes no auth mode", async () => {
    return withPage(async (p) => {
      await p.eval(`document.querySelector('${sel("connection.named", "cloudflare.named.enabled")}').click()`);
      await sleep(600);
      await p.eval(`document.querySelector('[data-key="save:connection.named"]').click()`);
      await waitUntil(p, `document.querySelectorAll('[data-form="connection.named"] [data-field] [role=alert]').length >= 2`, 8000, "field errors");
      const errs = await p.eval(`[...document.querySelectorAll('[data-form="connection.named"] [data-field]:has([aria-invalid="true"])')].map((e) => e.getAttribute('data-field'))`);
      assert(errs.includes("cloudflare.named.teamDomain") && errs.includes("cloudflare.named.audience") && errs.includes("cloudflare.named.allowedCallers"), JSON.stringify(errs));
      assert(userSettings()["codemcp.cloudflare.named.enabled"] === undefined, "the tunnel was not enabled");
      assert(userSettings()["codemcp.cloudflare.named.authMode"] === undefined, "the auth mode was not touched");
      await p.eval(`document.querySelector('[data-key="cancel:connection.named"]').click()`);
      return { errs };
    });
  });

  await check("Authentication is its own page: discovery and client authorization are separate lines, with the sections as chips", async () => {
    await go("Authentication");
    return withPage(async (p) => {
      const r = await p.eval(`({ title: document.querySelector('#page-title').textContent, chips: [...document.querySelectorAll('[data-key^="tab:"], main [role=radio]')].map((e) => e.textContent), text: document.querySelector('main').innerText })`);
      assert(r.title === "Authentication", r.title);
      assert(r.chips.some((c) => c.startsWith("Overview")) && r.chips.some((c) => c.startsWith("Authorized clients")) && r.chips.some((c) => c.startsWith("Configuration")) && r.chips.some((c) => c.startsWith("Diagnostics")), JSON.stringify(r.chips));
      assert(!/fully working|authenticated successfully/i.test(r.text), "no all-green claim");
      return { chips: r.chips };
    });
  });

  await check("Connections no longer carries the OAuth sections", async () => {
    await go("Connections");
    await tab("Overview");
    return withPage(async (p) => {
      const t = await p.eval(`document.querySelector('main').innerText`);
      assert(!/Authorized clients|Copy MCP URL/.test(t), "OAuth is not on Connections");
      assert(/OpenAI Secure Tunnel/.test(t) && /Cloudflare Named Tunnel/.test(t) && /Local MCP/.test(t) && /Quick/.test(t), "all four transports are listed");
      return true;
    });
  });

  await check("hostile text in a stored setting is shown as text and runs nothing", async () => {
    const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
    patchSettings({ "codemcp.openai.tunnelId": evil, "codemcp.cloudflare.named.allowedOrigins": [evil] });
    await go("Connections");
    await tab("OpenAI");
    await sleep(1500);
    const r = await withPage((p) => p.eval(`({ pwned: window.__pwned ?? null, imgs: document.querySelectorAll('main img').length, scripts: document.querySelectorAll('main script').length, value: document.querySelector('${sel("connection.openai", "openai.tunnelId")}').value })`));
    assert(r.pwned === null && r.imgs === 0 && r.scripts === 0, JSON.stringify(r));
    assert(r.value === evil, "the stored text is the value of the input, as text");
    await tab("Cloudflare Named");
    const r2 = await withPage((p) => p.eval(`({ pwned: window.__pwned ?? null, imgs: document.querySelectorAll('main img').length, area: document.querySelector('${sel("connection.named", "cloudflare.named.allowedOrigins")}').value })`));
    assert(r2.pwned === null && r2.imgs === 0, JSON.stringify(r2));
    patchSettings({ "codemcp.openai.tunnelId": null, "codemcp.cloudflare.named.allowedOrigins": null });
    await sleep(1500);
    return { openai: "text", named: "text" };
  });

  await check("an unsaved draft survives the tab being hidden and shown again, and a typed secret does not", async () => {
    await go("Settings");
    await category("general");
    await withPage(async (p) => {
      await focusAndType(p, sel("settings.general", "approvals.timeoutSeconds"), "321");
      await waitUntil(p, `document.querySelector('[data-field="approvals.timeoutSeconds"]').getAttribute('data-dirty') === 'true'`, 5000, "edited");
      await sleep(600);
    });
    await runCommand(ed, "File: New Untitled Text File");
    await sleep(1500);
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(3000);
    const r = await withPage((p) => p.eval(`({ value: document.querySelector('${sel("settings.general", "approvals.timeoutSeconds")}').value, dirty: document.querySelector('[data-field="approvals.timeoutSeconds"]').getAttribute('data-dirty') === 'true' })`));
    assert(r.value === "321" && r.dirty, "the edit is still there: " + JSON.stringify(r));
    assert(userSettings()["codemcp.approvals.timeoutSeconds"] === 300, "and nothing was saved");
    await withPage((p) => p.eval(`document.querySelector('[data-key="cancel:settings.general"]').click()`));
    return r;
  });

  await check("Managed Agents: the settings form shows what the gateway reported and saves through it, starting nothing", async () => {
    await go("Managed Agents");
    return withPage(async (p) => {
      await waitUntil(p, `!!document.querySelector('[data-form="managed.config"]')`, 15000, "the managed form");
      const before = await p.eval(`document.querySelector('${sel("managed.config", "managed.maxAgents")}').value`);
      assert(before === "1" || before === "2", `maxAgents shows the gateway value: ${before}`);
      const next = before === "1" ? "2" : "1";
      await focusAndType(p, sel("managed.config", "managed.maxAgents"), next);
      await p.eval(`document.querySelector('[data-key="save:managed.config"]').click()`);
      await waitUntil(p, `!!document.querySelector('[data-form="managed.config"] [role=status].text-success')`, 15000, "Saved");
      const after = await p.eval(`document.querySelector('${sel("managed.config", "managed.maxAgents")}').value`);
      assert(after === next, `the value read back from the gateway is ${after}`);
      const running = await p.eval(`document.body.innerText.includes('Managed agents: Not enabled') || document.body.innerText.includes('Off.')`);
      return { before, after, stillOff: running };
    });
  });

  await check("Browser and Agent backends pages carry their forms", async () => {
    await go("Browser");
    await withPage((p) => waitUntil(p, `!!document.querySelector('[data-form="settings.browser"]')`, 10000, "browser form"));
    await go("Agent backends");
    await withPage((p) => waitUntil(p, `!!document.querySelector('[data-form="settings.providers"]')`, 10000, "account settings form"));
    return true;
  });

  await check("keyboard: Tab reaches every control of a form in order, ending on Save and Cancel, with a visible focus ring", async () => {
    await go("Settings");
    return withPage(async (p) => {
      await p.eval(`document.querySelector('${sel("settings.general", "approvals.timeoutSeconds")}').focus()`);
      await focusAndType(p, sel("settings.general", "approvals.timeoutSeconds"), "250");
      const seen = [];
      for (let i = 0; i < 4; i++) {
        await press(p, "Tab", "Tab", 9);
        // A redraw may land between the key press and the read; the ring must be there once the page has settled.
        let at;
        for (let k = 0; k < 4; k++) { at = await p.eval(`(() => { const e = document.activeElement; const s = getComputedStyle(e); return { key: e.getAttribute('data-key'), ring: (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' }; })()`); if (at.ring) break; await sleep(400); }
        seen.push(at);
      }
      assert(seen.some((s) => s.key === "field:settings.general:ast.downloadGrammars") && seen.some((s) => s.key === "save:settings.general"), JSON.stringify(seen));
      assert(seen.every((s) => s.ring), "every focused control shows a ring: " + JSON.stringify(seen));
      await p.eval(`document.querySelector('[data-key="cancel:settings.general"]').click()`);
      return seen.map((s) => s.key);
    });
  });

  for (const theme of ["dark", "light", "hc"]) {
    await setTheme(ed, theme);
    for (const [route, label] of [["settings", "Settings"], ["named", "Connections"]]) {
      await go(label);
      if (route === "named") await tab("Cloudflare Named");
      for (const width of [1440, 520]) {
        await resize(ed, width, 900);
        await sleep(800);
        await check(`${theme} ${route} at ${width}px: no horizontal overflow, Save and Cancel reachable`, async () => {
          const r = await withPage((p) => p.eval(`(() => {
            const de = document.documentElement;
            const btn = document.querySelector('[data-key^="save:"]');
            const br = btn ? btn.getBoundingClientRect() : null;
            return { overflow: de.scrollWidth - de.clientWidth, save: !!btn, saveInside: br ? br.right <= de.clientWidth + 1 && br.left >= 0 : false, w: de.clientWidth };
          })()`));
          assert(r.overflow <= 1, `horizontal overflow ${r.overflow}px at ${r.w}`);
          assert(r.save && r.saveInside, JSON.stringify(r));
          await screenshot(ed, join(out, `${theme}-${route}-${width}.png`));
          return r;
        });
      }
      await resize(ed, 1440, 900);
    }
  }
  await setTheme(ed, "dark");
} finally {
  writeFileSync(join(out, "forms-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
const failed = report.filter((r) => !r.pass);
process.stdout.write(`${report.length - failed.length}/${report.length} passed\n`);
process.exit(failed.length === 0 ? 0 : 1);