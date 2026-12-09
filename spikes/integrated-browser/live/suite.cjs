// Spike: what does a stable editor expose for the integrated browser to a published (non-proposed) extension?
const vscode = require("vscode");
const fs = require("node:fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { vscode: vscode.version, remoteName: vscode.env.remoteName ?? null, appName: vscode.env.appName };
const safe = async (label, fn) => { try { out[label] = await fn(); } catch (e) { out[label] = { error: String(e && e.message || e).slice(0, 300) }; } };
function v0path(v) { return v.path.startsWith("/") ? v.path : "/" + v.path; }
function cdpProbe(url) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === "undefined") return reject(new Error("no global WebSocket in this host"));
    const ws = new WebSocket(url); let id = 0; const pending = new Map(); const res = { url: url.replace(/\/[^/]*$/, "/<path>") };
    const send = (method, params, sessionId) => new Promise((ok) => { const i = ++id; pending.set(i, ok); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
    const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("timeout " + JSON.stringify(res))); }, 15000);
    ws.onerror = (e) => { clearTimeout(t); reject(new Error("ws error")); };
    const events = []; res.events = events;
    ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } else if (d.method) events.push(d.method + (d.sessionId ? "@session" : "")); };
    ws.onopen = async () => {
      try {
        const targets = await send("Target.getTargets", {}); res.targets = (targets.result?.targetInfos ?? []).map((x) => ({ type: x.type, url: x.url.slice(0, 60), attached: x.attached })); res.getTargetsError = targets.error?.message;
        const created = await send("Target.createTarget", { url: "about:blank" }); res.createTarget = created.error ? created.error.message : "ok";
        if (created.result?.targetId) {
          const att = await send("Target.attachToTarget", { targetId: created.result.targetId, flatten: true }); res.attach = att.error ? att.error.message : "ok";
          const sid = att.result?.sessionId;
          if (sid) {
            const ev = await send("Runtime.evaluate", { expression: "1+1" }, sid); res.evaluate = ev.error ? ev.error.message : ev.result?.result?.value;
            const en = await send("Page.enable", {}, sid); res.pageEnable = en.error ? en.error.message : "ok";
            const nav = await send("Page.navigate", { url: "data:text/html,<title>hi</title><input id=a>" }, sid); res.navigate = nav.error ? nav.error.message : "ok";
            await new Promise((r2) => setTimeout(r2, 2500));
            const shot = await send("Page.captureScreenshot", { format: "png" }, sid); res.screenshot = shot.error ? shot.error.message : (shot.result?.data?.length ?? 0);
            const ev2 = await send("Runtime.evaluate", { expression: "document.title" }, sid); res.title = ev2.result?.result?.value;
          }
          const cl = await send("Target.closeTarget", { targetId: created.result.targetId }); res.close = cl.error ? cl.error.message : "ok";
        }
        clearTimeout(t); ws.close(); resolve(res);
      } catch (e) { clearTimeout(t); reject(e); }
    };
  });
}
exports.run = async function run() {
  out.openBrowserTabApi = typeof vscode.window.openBrowserTab;
  out.browserNamespaces = Object.keys(vscode).filter((k) => /brows/i.test(k));
  out.debuggerTypes = [];
  for (const ext of vscode.extensions.all) for (const d of (ext.packageJSON?.contributes?.debuggers ?? [])) if (/browser|chrome|edge|js-debug|pwa/i.test(d.type)) out.debuggerTypes.push({ ext: ext.id, type: d.type, label: d.label });
  const sessions = [];
  const sub1 = vscode.debug.onDidStartDebugSession((s) => sessions.push({ id: s.id, type: s.type, parent: s.parentSession?.id ?? null, name: s.name }));
  await safe("startDebugging", async () => {
    const ok = await vscode.debug.startDebugging(undefined, { type: "editor-browser", request: "launch", name: "spike", url: "about:blank" });
    return ok;
  });
  await sleep(4000);
  out.sessions = sessions;
  out.active = vscode.debug.activeDebugSession ? { id: vscode.debug.activeDebugSession.id, type: vscode.debug.activeDebugSession.type } : null;
  for (const s of sessions) {
    const live = vscode.debug.activeDebugSession && vscode.debug.activeDebugSession.id === s.id ? vscode.debug.activeDebugSession : undefined;
    void live;
  }
  // probe the child (and parent) for the CDP proxy request
  const all = [vscode.debug.activeDebugSession].filter(Boolean);
  out.proxy = [];
  for (const sess of all) {
    const r = { type: sess.type, id: sess.id };
    try { const v = await Promise.race([sess.customRequest("requestCDPProxy"), sleep(5000).then(() => { throw new Error("timeout"); })]); r.reply = typeof v === "object" ? { keys: Object.keys(v ?? {}), host: v?.host, port: v?.port, hasPath: !!v?.path } : String(v); }
    catch (e) { r.error = String(e && e.message || e).slice(0, 300); }
    if (r.reply && r.reply.port) {
      const url = "ws://" + r.reply.host + ":" + r.reply.port + (v0path(await sess.customRequest("requestCDPProxy")));
      r.cdp = await cdpProbe(url).catch((e) => ({ error: String(e && e.message || e).slice(0, 200) }));
    }
    out.proxy.push(r);
  }
  sub1.dispose();
  fs.writeFileSync(process.env.SPIKE_OUT, JSON.stringify(out, null, 2));
};
