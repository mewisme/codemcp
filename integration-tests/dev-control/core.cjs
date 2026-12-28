"use strict";
// Protocol of the CodeMCP dev-control helper (NOT shipped: see scripts/vsix-policy.mjs). Shared by the helper extension
// and scripts/dev-ctl.mjs. No `vscode` import: everything outside this file is injected, so the rules are unit-tested.
//
// Control directory layout (per user, mode 0700 where the platform has modes):
//   enabled                         empty file; without it the helper writes, reads and runs nothing
//   windows/<windowId>.json         one live descriptor per editor window (refreshed by heartbeat)
//   inbox/<windowId>/<cmdId>.json   commands for that window; consumed (deleted) BEFORE they run
//   outbox/<cmdId>.json             the outcome of a command
const nodeFs = require("node:fs");
const nodeOs = require("node:os");
const nodePath = require("node:path");
const nodeCrypto = require("node:crypto");

/** The only things a command may ask for. */
const VERBS = Object.freeze(["reload", "activate", "reconcile", "status"]);
/** The editor command behind each verb that runs one. */
const EDITOR_COMMANDS = Object.freeze({ reload: "workbench.action.reloadWindow", activate: "codemcp.activateHere", reconcile: "codemcp.reconcile" });
const COMMAND_TTL_MS = 30_000;
const HEARTBEAT_MS = 2_000;
const STALE_MS = 10_000;
const ID_RE = /^[a-z0-9-]{8,64}$/;

function isId(s) {
  return typeof s === "string" && ID_RE.test(s);
}

function newId() {
  return nodeCrypto.randomBytes(12).toString("hex");
}

/** The per-user control directory. */
function controlDir(env = process.env, platform = process.platform, home = nodeOs.homedir()) {
  if (env.CODEMCP_DEV_CONTROL) return env.CODEMCP_DEV_CONTROL;
  if (platform === "win32") return nodePath.join(env.LOCALAPPDATA || nodePath.join(home, "AppData", "Local"), "CodeMCP", "dev-control");
  return nodePath.join(env.XDG_STATE_HOME || nodePath.join(home, ".local", "state"), "codemcp", "dev-control");
}

function ensureDir(fs, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeJsonAtomic(fs, file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Validates the text of a command file. `now` is injected. */
function parseCommand(text, now) {
  let c;
  try {
    c = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (typeof c !== "object" || c === null || Array.isArray(c)) return { ok: false, reason: "not an object" };
  if (typeof c.verb !== "string" || !VERBS.includes(c.verb)) return { ok: false, reason: "verb not allowed" };
  if (typeof c.createdAt !== "number" || !Number.isFinite(c.createdAt)) return { ok: false, reason: "no creation time" };
  if (now - c.createdAt > COMMAND_TTL_MS) return { ok: false, reason: "expired" };
  if (c.createdAt - now > COMMAND_TTL_MS) return { ok: false, reason: "from the future" };
  return { ok: true, verb: c.verb, createdAt: c.createdAt };
}

/** A descriptor is live while its heartbeat is recent. */
function isLive(d, now) {
  return typeof d === "object" && d !== null && isId(d.windowId) && typeof d.heartbeatAt === "number" && now - d.heartbeatAt <= STALE_MS;
}

function normPath(p, platform = process.platform) {
  let s = String(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (platform === "win32") s = s.toLowerCase();
  return s;
}

/** How well a window's folders cover `target`: the length of the longest folder equal to or containing it, or -1. */
function coverage(folders, target, platform = process.platform) {
  const t = normPath(target, platform);
  let best = -1;
  for (const f of Array.isArray(folders) ? folders : []) {
    const n = normPath(f, platform);
    if ((t === n || t.startsWith(`${n}/`)) && n.length > best) best = n.length;
  }
  return best;
}

/** Picks one live window: by id, or by folder (longest cover, then newest heartbeat). Ambiguity is an error, never a guess. */
function selectWindow(descriptors, sel, now, platform = process.platform) {
  const live = descriptors.filter((d) => isLive(d, now));
  if (sel.windowId) {
    const d = live.find((x) => x.windowId === sel.windowId);
    return d ? { window: d } : { error: "no live window with that id" };
  }
  if (!sel.folder) {
    if (live.length === 1) return { window: live[0] };
    return { error: live.length === 0 ? "no live window" : "several live windows: pass --folder or --window-id" };
  }
  const scored = live.map((d) => ({ d, c: coverage(d.folders, sel.folder, platform) })).filter((x) => x.c >= 0);
  if (scored.length === 0) return { error: "no live window has that folder open" };
  scored.sort((a, b) => b.c - a.c || b.d.heartbeatAt - a.d.heartbeatAt);
  const top = scored.filter((x) => x.c === scored[0].c);
  if (top.length > 1 && top[0].d.heartbeatAt - top[1].d.heartbeatAt < HEARTBEAT_MS) return { error: "several windows have that folder open: pass --window-id" };
  return { window: scored[0].d };
}

/** The gateway processes that run from the extension installed at `extensionPath`. `processes`: { pid, command }, command = the full path, with or without arguments. */
function installedGateways(processes, extensionPath, platform = process.platform) {
  const exe = `${normPath(extensionPath, platform)}/bin/codemcp-gateway${platform === "win32" ? ".exe" : ""}`;
  return processes.filter(({ command }) => {
    const c = normPath(command, platform);
    return c === exe || c.startsWith(`${exe} `);
  }).map((p) => p.pid);
}

/** Code kernels that live in any window of this installation: each one has a directory below its extension host's. */
function retainedKernels(fs, storageDir, isAlive) {
  const base = nodePath.join(storageDir, "scratch", "eval");
  const directories = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  };
  let n = 0;
  for (const host of directories(base)) {
    const pid = /^host-(\d+)-/.exec(host)?.[1];
    // Earlier releases do not name the process: whether it lives is unknown, so its kernels count.
    if (pid === undefined || isAlive(Number(pid))) n += directories(nodePath.join(base, host)).length;
  }
  return n;
}

/**
 * What a reload or a gateway restart would interrupt, whoever started it. Throws when that cannot be found out: no answer is not
 * "nothing runs". `connect` resolves to a caller of gateway tools ({ value } or { error }), `kernels` counts the live kernels.
 */
async function activeWork({ connect, kernels }) {
  const found = [];
  const held = kernels();
  if (held > 0) found.push(`${held} execute session(s)`);
  const call = await connect();
  const r = await call("subagent_capacity");
  // Subagent runs end with the activation, so without an active workspace there are none.
  if (r.error !== undefined && /^NotActive\b/.test(r.error)) return found;
  if (r.error !== undefined) throw new Error(`the gateway did not say whether subagents run: ${r.error}`);
  const { running, queued } = r.value ?? {};
  if (!Number.isInteger(running) || !Number.isInteger(queued)) throw new Error("the gateway did not say whether subagents run");
  if (running + queued > 0) found.push(`${running + queued} subagent run(s)`);
  return found;
}

function readWindows(fs, dir) {
  const wdir = nodePath.join(dir, "windows");
  let names;
  try {
    names = fs.readdirSync(wdir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const d = JSON.parse(fs.readFileSync(nodePath.join(wdir, n), "utf8"));
      if (isId(d.windowId) && `${d.windowId}.json` === n) out.push(d);
    } catch {
      // half-written or foreign file: not a window
    }
  }
  return out;
}

/** CLI side: queues one command for a window and returns its id. */
function sendCommand(fs, dir, windowId, verb, now) {
  if (!isId(windowId)) throw new Error("bad window id");
  if (!VERBS.includes(verb)) throw new Error("verb not allowed");
  const cmdId = newId();
  const inbox = nodePath.join(dir, "inbox", windowId);
  ensureDir(fs, inbox);
  writeJsonAtomic(fs, nodePath.join(inbox, `${cmdId}.json`), { verb, createdAt: now });
  return cmdId;
}

/** CLI side: reads (and removes) the outcome of a command, or undefined while it is pending. */
function takeResult(fs, dir, cmdId) {
  if (!isId(cmdId)) throw new Error("bad command id");
  const file = nodePath.join(dir, "outbox", `${cmdId}.json`);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, detail: "unreadable outcome" };
  }
}

/** Keeps a message short and free of absolute paths. */
function sanitize(message) {
  return String(message).replace(/[A-Za-z]:[\\/][^\s'"]*|\/[^\s'"]{2,}/g, "<path>").slice(0, 300);
}

/**
 * The helper's behaviour. deps: { dir, fs?, now(), execute(command), folders(), codemcp() -> {version, active, path?, storage?}, pid }.
 * `tick()` is called on a timer: it keeps the descriptor fresh and runs queued commands. Inert while `enabled` is missing.
 */
function createController(deps) {
  const fs = deps.fs || nodeFs;
  const windowId = newId();
  const startedAt = deps.now();
  const file = nodePath.join(deps.dir, "windows", `${windowId}.json`);
  const inbox = nodePath.join(deps.dir, "inbox", windowId);
  let lastBeat = -Infinity;
  let wrote = false;

  const enabled = () => fs.existsSync(nodePath.join(deps.dir, "enabled"));
  const descriptor = () => {
    const c = deps.codemcp();
    return { windowId, pid: deps.pid, folders: deps.folders(), startedAt, heartbeatAt: deps.now(), codemcpVersion: c.version, codemcpActive: c.active, codemcpPath: c.path ?? null, codemcpStorage: c.storage ?? null };
  };
  const finish = (cmdId, ok, detail, raw = false) => {
    ensureDir(fs, nodePath.join(deps.dir, "outbox"));
    writeJsonAtomic(fs, nodePath.join(deps.dir, "outbox", `${cmdId}.json`), { cmdId, ok, detail: raw ? detail : sanitize(detail), at: deps.now() });
  };
  const remove = () => {
    if (!wrote) return;
    wrote = false;
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  };

  async function runOne(name) {
    const cmdId = name.slice(0, -".json".length);
    const path = nodePath.join(inbox, name);
    let text;
    try {
      text = fs.readFileSync(path, "utf8");
      // Consumed before anything runs: a reload cannot be replayed by the window that comes back from it.
      fs.unlinkSync(path);
    } catch {
      return;
    }
    const cmd = parseCommand(text, deps.now());
    if (!cmd.ok) {
      finish(cmdId, false, cmd.reason);
      return;
    }
    if (cmd.verb === "status") {
      finish(cmdId, true, JSON.stringify(descriptor()), true);
      return;
    }
    const command = EDITOR_COMMANDS[cmd.verb];
    if (cmd.verb === "reload") {
      // The outcome is written first: the window that would write it is about to disappear.
      finish(cmdId, true, "reloading");
      void Promise.resolve(deps.execute(command)).catch(() => undefined);
      return;
    }
    try {
      // A queued `activate` is the person's own request to take the workspace: no dialog is left waiting in the window.
      await deps.execute(command, ...(cmd.verb === "activate" ? [{ confirmed: true }] : []));
      finish(cmdId, true, "requested");
    } catch (e) {
      finish(cmdId, false, e instanceof Error ? e.message : "failed");
    }
  }

  async function tick() {
    if (!enabled()) {
      remove();
      return;
    }
    if (deps.now() - lastBeat >= HEARTBEAT_MS) {
      ensureDir(fs, nodePath.join(deps.dir, "windows"));
      writeJsonAtomic(fs, file, descriptor());
      lastBeat = deps.now();
      wrote = true;
    }
    let names;
    try {
      names = fs.readdirSync(inbox);
    } catch {
      return;
    }
    for (const n of names.sort()) if (n.endsWith(".json") && isId(n.slice(0, -".json".length))) await runOne(n);
  }

  return { windowId, tick, dispose: remove };
}

module.exports = { VERBS, EDITOR_COMMANDS, COMMAND_TTL_MS, HEARTBEAT_MS, STALE_MS, isId, newId, controlDir, ensureDir, parseCommand, isLive, coverage, selectWindow, installedGateways, retainedKernels, activeWork, readWindows, sendCommand, takeResult, sanitize, createController };
