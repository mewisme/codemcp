/* global fetch */
// Development Chrome with ONE persistent profile (<repo>/.local/chrome) for live provider tests.
//   node scripts/dev-chrome.mjs login    open Chrome visibly on chatgpt.com + claude.ai, wait until the person
//                                        closes it, then verify both sign-ins in a controlled session
//   node scripts/dev-chrome.mjs verify   only verify (launches the profile, probes, closes ONLY that session)
// The profile is never deleted or recreated. CDP is loopback-only on an ephemeral port. No cookie, token or
// storage value is read or printed: probes return booleans and short non-sensitive reasons.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const userDataDir = join(root, ".local", "chrome");
const portFile = join(userDataDir, "DevToolsActivePort");
const candidates = [
  process.env["CODEMCP_CHROME_PATH"],
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);
const chrome = candidates.find((p) => existsSync(p));
if (!chrome) throw new Error("Google Chrome was not found (set CODEMCP_CHROME_PATH)");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Chrome sets navigator.webdriver when it is asked for debugging port 0 (a signal ChatGPT's bot check reads), so an
// explicit free loopback port is reserved first (same approach as branch main).
function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
}
let debugPort = 0;
const baseArgs = [
  `--user-data-dir=${userDataDir}`,
  "--profile-directory=Default",
  "--remote-debugging-port=__PORT__",
  "--remote-debugging-address=127.0.0.1",
  "--no-first-run",
  "--no-default-browser-check",
];

async function launch(urls, { cdp = true } = {}) {
  if (cdp) debugPort = await freePort();
  mkdirSync(userDataDir, { recursive: true });
  // A stale port file from an earlier run must not be mistaken for this run's endpoint.
  rmSync(portFile, { force: true });
  const args = cdp ? baseArgs.map((a) => a.replace("__PORT__", String(debugPort))) : baseArgs.filter((a) => !a.startsWith("--remote-debugging"));
  const child = spawn(chrome, [...args, ...urls], { stdio: "ignore", windowsHide: false });
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  return { child, exited };
}

async function endpoint() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      const v = await r.json();
      if (v.webSocketDebuggerUrl) return v.webSocketDebuggerUrl;
    } catch {
      // not listening yet
    }
    await sleep(150);
  }
  throw new Error("Chrome did not publish its DevTools endpoint");
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.next = 1;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error("CDP connect failed"));
    });
    this.ws.onmessage = (m) => {
      const v = JSON.parse(String(m.data));
      const p = v.id && this.pending.get(v.id);
      if (p) {
        this.pending.delete(v.id);
        if (v.error) p.rej(new Error(v.error.message));
        else p.res(v.result);
      }
    };
  }
  call(method, params = {}, sessionId) {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  close() {
    this.ws.close();
  }
}

const chatgptProbe = `(async()=>{
  const out={origin:location.origin,path:location.pathname,title:document.title.slice(0,80)};
  let authenticated=false;
  try{const r=await fetch('/api/auth/session',{credentials:'include',cache:'no-store',redirect:'error',headers:{accept:'application/json'}});
    const ct=(r.headers.get('content-type')||'').toLowerCase();
    if(r.ok&&ct.includes('json')){const p=await r.json();const u=p&&p.user;
      const exp=!p.expires||Date.parse(p.expires)>Date.now();
      authenticated=Boolean(u&&typeof u==='object'&&Object.keys(u).length>0&&!p.error&&exp);}
    out.sessionHttp=r.status;}catch(e){out.sessionError=String(e&&e.name||'error').slice(0,40);}
  out.sessionAuthenticated=authenticated;
  out.composer=Boolean(document.querySelector('[data-testid="prompt-textarea"], #prompt-textarea, [contenteditable="true"][data-lexical-editor="true"], form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"], form textarea, [contenteditable="true"][role="textbox"]'));out.temporary=location.search.includes('temporary-chat=true');
  out.challenge=/just a moment|verify you are human|security verification/i.test(document.title+' '+(document.body?.innerText||'').slice(0,400));
  out.loginPrompt=[...document.querySelectorAll('a,button')].some(e=>/^(log in|sign up|sign in)$/i.test((e.innerText||'').trim()));
  return out;})()`;

const claudeProbe = `(async()=>{
  const out={origin:location.origin,path:location.pathname,title:document.title.slice(0,80)};
  let orgs=null;
  try{const r=await fetch('/api/organizations',{credentials:'include',cache:'no-store',redirect:'error',headers:{accept:'application/json'}});
    out.orgHttp=r.status;
    const ct=(r.headers.get('content-type')||'').toLowerCase();
    if(r.ok&&ct.includes('json')){const p=await r.json();orgs=Array.isArray(p)&&p.length>0;}
  }catch(e){out.orgError=String(e&&e.name||'error').slice(0,40);}
  out.orgSession=orgs===true;
  out.composer=Boolean(document.querySelector('div.ProseMirror[contenteditable="true"],[contenteditable="true"][role="textbox"],fieldset [contenteditable="true"]'));
  out.challenge=/just a moment|verify you are human|security verification/i.test(document.title+' '+(document.body?.innerText||'').slice(0,400));
  out.loginPrompt=/\\/login|\\/signup/.test(location.pathname)||[...document.querySelectorAll('a,button')].some(e=>/^(continue with google|continue with email|log in|sign in)$/i.test((e.innerText||'').trim()));
  return out;})()`;

function judge(name, o) {
  if (o.error) return { provider: name, result: "unverified", reason: o.error };
  if (o.challenge) return { provider: name, result: "unverified", reason: "a verification challenge is showing; complete it in the browser" };
  const authed = name === "chatgpt" ? o.sessionAuthenticated && o.composer : o.orgSession && o.composer && !o.loginPrompt;
  if (authed) return { provider: name, result: "authenticated", reason: "server session valid and the composer is present" };
  const redirected = o.origin && !/(chatgpt\.com|claude\.ai)$/.test(new URL(o.origin).host);
  if (redirected) return { provider: name, result: "unverified", reason: "redirected off the provider host" };
  if (o.loginPrompt || (name === "chatgpt" && o.sessionHttp === 200 && !o.sessionAuthenticated) || o.orgHttp === 401 || o.orgHttp === 403)
    return { provider: name, result: "not_authenticated", reason: "the provider shows its sign-in page / the session endpoint reports no user" };
  return { provider: name, result: "unverified", reason: `signals inconclusive (http ${o.sessionHttp ?? o.orgHttp ?? "n/a"}, composer ${o.composer})` };
}

async function probeOne(cdp, url, expr) {
  // Open the page with NO client attached (an attached debugger during the first load makes Cloudflare show its
  // bot check), give the page time to settle, and only then attach for read-only evaluation (no Page/Runtime.enable).
  const { targetId } = await cdp.call("Target.createTarget", { url });
  await sleep(Number(process.env["CODEMCP_DEV_CHROME_SETTLE_MS"] ?? 8000));
  const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
  try {
    let last = null;
    for (let i = 0; i < 40; i++) {
      try {
        const e = await cdp.call("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
        last = e.result?.value ?? { error: "no value" };
        const settled = !last.challenge && (last.composer || last.loginPrompt || last.sessionHttp === 401 || last.orgHttp === 401);
        if (settled) break;
      } catch (e) {
        last = { error: String(e.message).slice(0, 80) };
      }
      await sleep(1500);
    }
    return last ?? { error: "page did not finish loading" };
  } finally {
    await cdp.call("Target.closeTarget", { targetId }).catch(() => {});
  }
}

async function verify() {
  const { child, exited } = await launch(["about:blank"]);
  const cdp = new Cdp(await endpoint());
  await cdp.ready;
  const results = [];
  try {
    const g = await probeOne(cdp, "https://chatgpt.com/?temporary-chat=true", chatgptProbe);
    const c = await probeOne(cdp, "https://claude.ai/new", claudeProbe);
    if (process.env["CODEMCP_DEV_CHROME_DEBUG"]) console.log("PROBES " + JSON.stringify({ chatgpt: g, claude: c }));
    const [chatgptName, claudeName] = ["chatgpt", "claude"];
    results.push(judge(chatgptName, g), judge(claudeName, c));
  } finally {
    // Close only the browser this script started; the profile directory stays intact.
    await cdp.call("Browser.close").catch(() => {});
    cdp.close();
    await Promise.race([exited, sleep(8000)]);
    if (child.exitCode === null) child.kill();
  }
  console.log("VERIFY_RESULT " + JSON.stringify(results));
  return results;
}

const mode = process.argv[2] ?? "login";
console.log(`chrome=${chrome}`);
console.log(`profile=${userDataDir.replace(root, "<repo>")} (profile-directory=Default)`);
if (mode === "login") {
  // No remote-debugging flag at all while the person signs in: an enabled CDP endpoint makes Claude/ChatGPT raise bot checks.
  const { child, exited } = await launch(["https://chatgpt.com/", "https://claude.ai/"], { cdp: false });
  console.log(`LOGIN_BROWSER_OPEN pid=${child.pid} (no CDP endpoint)`);
  const code = await exited;
  console.log(`LOGIN_BROWSER_CLOSED exit=${code}`);
  await sleep(2500); // let Chrome release the profile lock
}
await verify();
