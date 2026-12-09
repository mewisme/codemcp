/* global fetch */
// Read-only exploration of the ChatGPT composer's connector mention on the persistent dev profile.
// Types "@<name>" with real input events, records the shape (tags, roles, attributes) of the floating menu and of the
// chip after choosing the entry, then clears the composer. It NEVER presses Send. Output has no cookies/storage.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, ".local", "chrome");
const name = process.argv[2] ?? "PC";
const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const attach = Number(process.env["CDP_PORT"] ?? 0);
const port =
  attach ||
  (await new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  }));
const child = attach ? null : spawn(chrome, [`--user-data-dir=${dir}`, "--profile-directory=Default", `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
const exited = child ? new Promise((r) => child.once("exit", r)) : Promise.resolve();
let ws;
for (let i = 0; i < 100 && !ws; i++) {
  try {
    ws = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl;
  } catch {
    await sleep(150);
  }
}
const sock = new WebSocket(ws);
await new Promise((r) => (sock.onopen = r));
let n = 1;
const pending = new Map();
sock.onmessage = (m) => {
  const v = JSON.parse(String(m.data));
  const p = v.id && pending.get(v.id);
  if (p) {
    pending.delete(v.id);
    if (v.error) p.rej(new Error(v.error.message));
    else p.res(v.result);
  }
};
const call = (method, params = {}, sessionId) =>
  new Promise((res, rej) => {
    const id = n++;
    pending.set(id, { res, rej });
    sock.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
const { targetId } = await call("Target.createTarget", { url: "https://chatgpt.com/?temporary-chat=true" });
await sleep(9000);
const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
const ev = async (expression) => (await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
const SEL = '[data-testid="prompt-textarea"], #prompt-textarea, [contenteditable="true"][data-lexical-editor="true"], form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]';
const shape = `(()=>{const attrs=(e)=>Object.fromEntries([...e.attributes].filter(a=>!/^(style|class)$/.test(a.name)).map(a=>[a.name,a.value.slice(0,80)]));
 const vis=(e)=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0};
 const menu=[...document.querySelectorAll('[role="listbox"],[role="menu"],[role="option"],[cmdk-root],[data-radix-popper-content-wrapper],[data-testid*="mention"],[data-testid*="popover"]')].filter(vis).slice(0,8).map(e=>({tag:e.tagName,attrs:attrs(e),text:(e.innerText||'').replace(/\\s+/g,' ').slice(0,200),children:[...e.querySelectorAll('[role="option"],[role="menuitem"],button,li')].filter(vis).slice(0,8).map(c=>({tag:c.tagName,attrs:attrs(c),text:(c.innerText||'').replace(/\\s+/g,' ').slice(0,80)}))}));
 const c=document.querySelector(${JSON.stringify(SEL)});
 const chips=c?[...c.querySelectorAll('*')].filter(e=>e.attributes.length&&/mention|plugin|keyword|data-id/.test(e.outerHTML.slice(0,300))).slice(0,6).map(e=>({tag:e.tagName,attrs:attrs(e),text:(e.innerText||'').slice(0,40)})):[];
 return {composerText:(c?.innerText||'').slice(0,80),composerHtml:(c?.innerHTML||'').slice(0,600),menu,chips};})()`;
const popup = `(()=>{const attrs=(e)=>Object.fromEntries([...e.attributes].filter(a=>!/^(style|class|src|href)$/.test(a.name)).map(a=>[a.name,a.value.slice(0,60)]));
 const c=document.querySelector(${JSON.stringify(SEL)});
 const hits=[...document.querySelectorAll('body *')].filter(e=>{if(c&&c.contains(e))return false;const r=e.getBoundingClientRect();if(!(r.width>0&&r.height>0&&r.height<120))return false;const t=(e.innerText||'').trim();return e.matches("button[data-list-navigation-item]")});
 return hits.slice(0,3).map(e=>{const chain=[];for(let n=e,i=0;n&&i<7;n=n.parentElement,i++)chain.push({tag:n.tagName,attrs:attrs(n),pos:getComputedStyle(n).position});return {text:(e.innerText||'').slice(0,60),chain}})})()`;
const out = { title: await ev("document.title"), composer: await ev(`Boolean(document.querySelector(${JSON.stringify(SEL)}))`) };
await ev(`document.querySelector(${JSON.stringify(SEL)})?.focus()`);
await call("Input.insertText", { text: `@${name}` }, sessionId);
await sleep(1500);
out.afterTyping = await ev(shape);
out.popup = await ev(popup);
out.highlighted = (out.popup ?? []).map((p) => ({ text: p.text, id: p.chain[0].attrs["data-plugin-impression-id"], current: p.chain[0].attrs["aria-current"] }));
if (out.popup?.some((p) => p.chain[0].attrs["aria-current"] === "true" && p.text.split("\n")[0] === name)) {
await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
await call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
}
await sleep(1200);
out.afterEnter = await ev(shape);
out.sendControlsVisible = await ev(`[...document.querySelectorAll('[data-testid="send-button"]')].length`);
// clear the composer without sending
await ev(`(()=>{const c=document.querySelector(${JSON.stringify(SEL)});c.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);return true})()`);
await sleep(500);
out.cleared = await ev(`(document.querySelector(${JSON.stringify(SEL)})?.innerText||'').trim()===''`);
console.log("EXPLORE " + JSON.stringify(out, null, 1));
process.exitCode = 0;
await call("Target.closeTarget", { targetId }).catch(() => {});
if (!attach) await call("Browser.close").catch(() => {});
await Promise.race([exited, sleep(8000)]);
sock.close();
process.exit(0);
