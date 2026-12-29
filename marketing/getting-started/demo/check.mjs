// Proves the feature of the film without an editor: the recorded edits are applied to a copy of the demo project, its tests run, and
// the page is used in a real browser: nine cards, a click on My tasks, Maya's three, a reload, still three.
//   node marketing/getting-started/demo/check.mjs      (CHROME_PATH names another Chrome)
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { feature } from "./feature.mjs";

const { fetch, WebSocket } = globalThis;
const here = dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_PATH ?? { win32: "C:/Program Files/Google/Chrome/Application/chrome.exe", darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }[process.platform] ?? "google-chrome";
const base = mkdtempSync(join(tmpdir(), "film-check-"));
const project = join(base, "task-board");
const running = [];
const same = (found, wanted, what) => {
  if (JSON.stringify(found) !== JSON.stringify(wanted)) throw new Error(`${what}: ${JSON.stringify(found)}, expected ${JSON.stringify(wanted)}`);
  process.stdout.write(`ok  ${what}\n`);
};
const read = (path) => readFileSync(join(project, path), "utf8").replaceAll("\r\n", "\n");
const start = (command, args, options) => { const p = spawn(command, args, { stdio: "ignore", ...options }); running.push(p); return p; };
const passes = () => Number(/ℹ pass (\d+)/.exec(spawnSync(process.execPath, ["--test", "--test-reporter=spec"], { cwd: project, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } }).stdout)?.[1]);

function edit({ path, edits }) {
  let text = read(path);
  for (const { oldText, newText } of edits) {
    if (text.split(oldText).length !== 2) throw new Error(`${path}: this text must stand there once: ${oldText}`);
    if (Math.max(oldText.length, newText.length) > 400) throw new Error(`${path}: an edit is too long for the approval page`);
    text = text.replace(oldText, () => newText);
  }
  writeFileSync(join(project, path), text);
}

async function browser(url) {
  const profile = join(base, "chrome");
  start(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"]);
  const file = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(file); i++) await sleep(100);
  await sleep(200);
  const port = readFileSync(file, "utf8").split("\n")[0];
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  const waiting = new Map();
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  let id = 0;
  const send = (method, params = {}) => new Promise((done, fail) => {
    waiting.set(++id, (m) => (m.error ? fail(new Error(m.error.message)) : done(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  await send("Page.navigate", { url });
  await sleep(1000);
  return {
    state: () => evaluate("({ cards: document.querySelectorAll('.card').length, owners: [...new Set([...document.querySelectorAll('.card .owner')].map((e) => e.lastChild.data))].sort(), pressed: document.querySelector('#my-tasks')?.ariaPressed ?? null })"),
    click: async () => {
      const at = await evaluate("(() => { const r = document.querySelector('#my-tasks').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
      await sleep(200);
    },
    reload: async () => { await send("Page.reload"); await sleep(1000); },
    close: () => send("Browser.close").catch(() => undefined),
  };
}

let page;
try {
  cpSync(join(here, "task-board"), project, { recursive: true });
  same(passes(), 2, "tests before the feature");
  const port = await new Promise((done) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => done(p)); }); });
  start(process.execPath, ["serve.js"], { cwd: project, env: { ...process.env, PORT: String(port) } });
  await sleep(500);
  const everyone = ["Ines", "Maya", "Sam", "Theo"];
  page = await browser(`http://127.0.0.1:${port}/`);
  same(await page.state(), { cards: 9, owners: everyone, pressed: null }, "before: nine tasks and no filter");

  edit(feature.filter);
  edit(feature.board);
  writeFileSync(join(project, feature.tests.path), feature.tests.content);
  same(passes(), 4, "tests with the feature");
  await page.reload();
  same(await page.state(), { cards: 9, owners: everyone, pressed: "false" }, "after: nine tasks and the filter off");
  await page.click();
  same(await page.state(), { cards: 3, owners: ["Maya"], pressed: "true" }, "My tasks: Maya's three");
  await page.reload();
  same(await page.state(), { cards: 3, owners: ["Maya"], pressed: "true" }, "after a reload: still selected, the same three");

  const recorded = JSON.parse(readFileSync(join(here, "recorded/transcript.json"), "utf8"));
  const asked = Object.fromEntries(recorded.map((e) => [e.id, e.args]));
  same([asked["build.filter"], asked["build.board"], asked["build.tests"]], [feature.filter, feature.board, feature.tests], "the recorded run used the same edits");
} catch (error) {
  process.stdout.write(`FAILED  ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await page?.close();
  for (const p of running) p.kill();
  await sleep(500);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit();
