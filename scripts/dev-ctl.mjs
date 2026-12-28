// Development loop in the user's real VS Code: build, install, reload a window, make its workspace the active CodeMCP
// workspace, and verify it through the gateway's loopback MCP endpoint. Drives the dev-control helper extension
// (integration-tests/dev-control, never shipped). Nothing here answers an approval page or clears a blocked lease.
//
// usage: node scripts/dev-ctl.mjs <command> [--folder <dir>] [--window-id <id>] [--timeout <s>]
//   install-helper             package + install the helper into Stable and create the `enabled` flag
//   enable | disable           create / remove the `enabled` flag
//   windows                    live editor windows (id, folders, CodeMCP version)
//   status                     the selected window's descriptor, as the window itself reports it
//   reload [--force]           reload the window (refused while anybody's execute sessions or subagents run, or when that
//                              cannot be checked, unless --force)
//   activate [--open]          make the window's workspace the active one; --open opens a window for the folder first
//   cycle [--skip-build] [--force]
//                              build, stop the gateway of the installed extension, install the VSIX, reload, activate, verify
//   (--folder defaults to the current directory)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const core = require("../integration-tests/dev-control/core.cjs");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = core.controlDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (k) => argv.includes(k);
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
const folder = resolve(opt("--folder") ?? process.cwd());
const windowIdArg = opt("--window-id");
const timeoutMs = Number(opt("--timeout") ?? 45) * 1000;

class Fail extends Error {}
const fail = (m) => {
  throw new Fail(m);
};
const log = (m) => console.log(m);

function codeCli() {
  if (process.env.CODEMCP_DEV_CODE) return process.env.CODEMCP_DEV_CODE;
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? "", "Programs", "Microsoft VS Code", "bin", "code.cmd");
  return "code";
}

function runCode(args) {
  const line = [`"${codeCli()}"`, ...args.map((a) => `"${a}"`)].join(" ");
  return spawnSync(line, { shell: true, encoding: "utf8" });
}

const enabledFile = join(dir, "enabled");
function requireEnabled() {
  if (!existsSync(enabledFile)) fail(`dev control is not enabled: run "node scripts/dev-ctl.mjs install-helper" (creates ${enabledFile})`);
}

const windows = () => core.readWindows(fs, dir);
function pick() {
  return core.selectWindow(windows(), windowIdArg ? { windowId: windowIdArg } : { folder }, Date.now());
}

async function waitFor(what, fn, ms = timeoutMs) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await sleep(300);
  }
}

async function send(win, verb, ms = 15_000) {
  const id = core.sendCommand(fs, dir, win.windowId, verb, Date.now());
  const r = await waitFor(`the window to answer "${verb}"`, () => core.takeResult(fs, dir, id), ms);
  if (!r.ok) fail(`${verb} failed: ${r.detail}`);
  return r;
}

// --- gateway loopback ------------------------------------------------------------------------------------------------

function endpointFile() {
  const base = process.env.CODEMCP_STATE_DIR ?? (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? "", "CodeMCP", "coordination") : undefined);
  return base ? join(base, "mcp-endpoint.json") : undefined;
}

async function loopback() {
  const f = endpointFile();
  if (!f || !existsSync(f)) fail("the gateway's local HTTP endpoint is off (no mcp-endpoint.json): enable it in CodeMCP settings first");
  const ep = JSON.parse(readFileSync(f, "utf8"));
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}` };
  const post = async (body, sid) => {
    const r = await globalThis.fetch(ep.url, { method: "POST", headers: sid ? { ...headers, "mcp-session-id": sid } : headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    return { sid: r.headers.get("mcp-session-id"), text: await r.text() };
  };
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "dev-ctl", version: "0" } } });
  const sid = init.sid ?? undefined;
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  const rpc = async (method, params) => {
    const { text } = await post({ jsonrpc: "2.0", id: 2, method, params }, sid);
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };
  // In code mode native tools are not public: they are called through execute.
  const codeMode = (await rpc("tools/list", {})).result?.tools?.some((t) => t.name === "search") === true;
  return async (name, args = {}) => {
    const msg = await rpc("tools/call", codeMode ? { name: "execute", arguments: { action: "call", tool: name, args } } : { name, arguments: args });
    if (msg.error) return { error: msg.error.message ?? "error" };
    const r = msg.result ?? {};
    return r.isError ? { error: String(r.content?.[0]?.text ?? "error").slice(0, 200) } : { value: r.structuredContent ?? {} };
  };
}

function rootPaths(info) {
  return (info.roots ?? []).filter((r) => r.scheme === "file").map((r) => fileURLToPath(r.uri));
}

/** Waits until the ACTIVE workspace contains `target` and its generation stops moving; returns the info. */
async function verifyActive(target, ms) {
  const call = await loopback();
  let last;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await call("workspace_info");
    const matches = r.value && rootPaths(r.value).some((p) => core.coverage([p], target) >= 0);
    if (matches) {
      if (last === r.value.generation) return r.value;
      last = r.value.generation;
    } else last = undefined;
    await sleep(700);
  }
  fail(`the active workspace is not ${target} after ${ms / 1000}s (a handoff may still be waiting for the other window, or the lease is blocked: nothing was forced)`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Refuses `what` while work of any client runs, and when that cannot be found out. */
async function refuseWhileBusy(what, win) {
  if (flag("--force")) return;
  let work;
  try {
    if (typeof win.codemcpStorage !== "string") throw new Error("the helper in the window is too old: run install-helper and reload the window");
    work = await core.activeWork({ connect: loopback, kernels: () => core.retainedKernels(fs, win.codemcpStorage, isAlive) });
  } catch (e) {
    fail(`refusing to ${what}: could not check what is running (${e instanceof Error ? e.message : String(e)}); use --force to do it anyway`);
  }
  if (work.length > 0) fail(`refusing to ${what}: ${work.join(", ")} running (use --force to interrupt)`);
}

// --- steps -------------------------------------------------------------------------------------------------------------

async function openWindow() {
  log(`opening a window for ${folder}`);
  const line = `"${codeCli()}" --new-window "${folder}"`;
  spawn(line, { shell: true, detached: true, stdio: "ignore" }).unref();
  return waitFor("the new window to report in (is the helper installed and enabled?)", () => {
    const s = pick();
    return s.window?.codemcpActive ? s.window : undefined;
  }, 90_000);
}

async function selectOrOpen(open) {
  let s = pick();
  if (s.window) return s.window;
  if (open && !windowIdArg) return openWindow();
  return fail(s.error);
}

async function reload(win) {
  const t0 = Date.now();
  await send(win, "reload");
  const back = await waitFor("the window to come back after the reload", () => {
    const s = pick();
    return s.window && s.window.windowId !== win.windowId && s.window.startedAt >= t0 && s.window.codemcpActive ? s.window : undefined;
  }, 90_000);
  log(`reloaded: window ${back.windowId}`);
  return back;
}

async function activate(win) {
  await waitFor("CodeMCP to be active in the window", () => {
    const s = pick();
    return s.window?.codemcpActive ? s.window : undefined;
  }, 60_000);
  await send(win, "activate");
  const info = await verifyActive(folder, timeoutMs);
  log(`active: ${info.roots.map((r) => r.name).join(", ")} generation ${info.generation}`);
}

function gatewayProcesses() {
  const [cmd, args] = process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name='codemcp-gateway.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.ExecutablePath)\" }"]]
    : ["ps", ["-axww", "-o", "pid=,command="]];
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) fail(`could not list the running gateways: ${(r.stderr || r.error?.message || "").trim()}`);
  return [...r.stdout.matchAll(/^\s*(\d+) (.+?)\r?$/gm)].map(([, pid, line]) => ({ pid: Number(pid), command: line }));
}

/** Stops the gateway of the extension installed in the window's editor; those of test runs and other installations stay. */
function stopGateway(win) {
  if (win.codemcpPath === null) return; // CodeMCP is not installed yet
  if (typeof win.codemcpPath !== "string") fail("the helper in the window is too old: run install-helper and reload the window");
  for (const pid of core.installedGateways(gatewayProcesses(), win.codemcpPath)) {
    try {
      process.kill(pid);
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  }
}

function run(cmd, args, cwd = root) {
  log(`> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
}

async function installVsix(win) {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const vsix = join(root, "dist-vsix", `codemcp-${version}-${process.platform}-${process.arch}.vsix`);
  if (!existsSync(vsix)) fail(`no VSIX at ${vsix}`);
  // The old gateway keeps its files locked and the extension's supervisor respawns it, so stop it before each attempt.
  for (let attempt = 1; attempt <= 4; attempt++) {
    stopGateway(win);
    const r = runCode(["--install-extension", vsix, "--force"]);
    if (r.status === 0) return;
    log(`install attempt ${attempt} failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop()}`);
    await sleep(1000);
  }
  fail("could not install the VSIX");
}

async function cycle(win) {
  if (!flag("--skip-build")) {
    run("node", ["scripts/build-native.mjs", "--debug"]);
    run("pnpm", ["run", "build:ts"]);
    run("node", ["scripts/package.mjs"]);
  }
  await refuseWhileBusy("cycle", win);
  await installVsix(win);
  const back = await reload(win);
  await activate(back);
}

async function installHelper() {
  const helper = join(root, "integration-tests", "dev-control");
  const out = join(root, ".local", "dev-control.vsix");
  rmSync(out, { force: true });
  run("node", [join(root, "node_modules", "@vscode", "vsce", "vsce"), "package", "--no-dependencies", "--skip-license", "--allow-missing-repository", "-o", out], helper);
  const r = runCode(["--install-extension", out, "--force"]);
  if (r.status !== 0) fail(`install failed: ${(r.stderr || r.stdout || "").trim()}`);
  core.ensureDir(fs, dir);
  writeFileSync(enabledFile, "");
  log(`helper installed; dev control enabled (${dir}). Reload the window once so it starts.`);
}

// --- main --------------------------------------------------------------------------------------------------------------

async function main() {
  switch (command) {
    case "install-helper":
      return installHelper();
    case "enable":
      core.ensureDir(fs, dir);
      writeFileSync(enabledFile, "");
      return log(`enabled: ${dir}`);
    case "disable":
      rmSync(enabledFile, { force: true });
      return log("disabled");
    case "windows": {
      requireEnabled();
      const list = windows().filter((d) => core.isLive(d, Date.now()));
      if (list.length === 0) return log("no live windows");
      for (const d of list) log(`${d.windowId}  codemcp ${d.codemcpVersion ?? "-"}${d.codemcpActive ? "" : " (not active)"}  ${d.folders.join(" | ")}`);
      return;
    }
    case "status": {
      requireEnabled();
      const w = await selectOrOpen(false);
      return log(JSON.stringify(JSON.parse((await send(w, "status")).detail), null, 2));
    }
    case "reload": {
      requireEnabled();
      const win = await selectOrOpen(false);
      await refuseWhileBusy("reload", win);
      return void (await reload(win));
    }
    case "activate": {
      requireEnabled();
      return activate(await selectOrOpen(flag("--open")));
    }
    case "cycle": {
      requireEnabled();
      return cycle(await selectOrOpen(flag("--open")));
    }
    default:
      return fail("usage: node scripts/dev-ctl.mjs <install-helper|enable|disable|windows|status|reload|activate|cycle> [--folder <dir>] [--window-id <id>] [--open] [--force] [--skip-build] [--timeout <s>]");
  }
}

main().catch((e) => {
  console.error(e instanceof Fail ? e.message : `dev-ctl: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
