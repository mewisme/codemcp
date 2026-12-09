// Spike: does the Integrated Browser keep a login (cookie) after the tab closes and after the editor restarts?
const vscode = require("vscode");
const fs = require("node:fs");
const http = require("node:http");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
exports.run = async function run() {
  const out = { vscode: vscode.version, phase: process.env.SPIKE_PHASE };
  const inspect = vscode.workspace.getConfiguration().inspect("workbench.browser.dataStorage");
  out.dataStorageSetting = inspect ? { default: inspect.defaultValue, global: inspect.globalValue, workspace: inspect.workspaceValue } : "not registered";
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url.startsWith("/persist")) { res.setHeader("set-cookie", "sid=PERSISTED; Path=/; Max-Age=3600"); res.end("<title>set</title>set"); }
    else res.end("<title>who</title><p>cookies: [" + (req.headers.cookie || "none") + "]</p>");
  });
  await new Promise((r) => server.listen(Number(process.env.SPIKE_PORT), "127.0.0.1", r));
  const ok = await vscode.debug.startDebugging(undefined, { type: "editor-browser", request: "launch", name: "spike", url: "about:blank" });
  await sleep(3000);
  const child = vscode.debug.activeDebugSession;
  const px = await child.customRequest("requestCDPProxy");
  const open = (url) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${px.host}:${px.port}${px.path.startsWith("/") ? px.path : "/" + px.path}`);
    let id = 0; const pend = new Map();
    const send = (method, params, sessionId) => new Promise((ok2) => { const i = ++id; pend.set(i, ok2); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
    ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
    ws.onerror = () => reject(new Error("ws"));
    ws.onopen = async () => {
      const t = await send("Target.createTarget", { url: "about:blank" });
      const a = await send("Target.attachToTarget", { targetId: t.result.targetId, flatten: true });
      const sid = a.result.sessionId;
      await send("Page.navigate", { url }, sid);
      await sleep(1500);
      const ev = await send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true }, sid);
      await send("Target.closeTarget", { targetId: t.result.targetId });
      ws.close();
      resolve(ev.result?.result?.value);
    };
  });
  const base = "http://127.0.0.1:" + process.env.SPIKE_PORT;
  if (process.env.SPIKE_PHASE === "1") { out.setCookie = await open(base + "/persist"); out.afterTabClose = await open(base + "/who"); }
  else out.afterRestart = await open(base + "/who");
  server.close();
  fs.writeFileSync(process.env.SPIKE_OUT, JSON.stringify(out, null, 2));
};
