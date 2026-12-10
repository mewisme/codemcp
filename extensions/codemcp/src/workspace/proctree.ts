import { execFile } from "node:child_process";

/**
 * What is known about the end of a process tree that CodeMCP started and then tried to stop.
 * - `gone`: every process of the tree that could be identified is demonstrably not running any more.
 * - `survivors`: at least one is still running after the termination was attempted and retried (`survivors` counts them).
 * - `unknown`: the kill was attempted but the tree could not be inspected, so nothing can be claimed.
 */
export interface Termination {
  outcome: "gone" | "survivors" | "unknown";
  survivors: number;
  method: "process-group" | "taskkill";
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

/** The default budget for killing and verifying a tree. Never waits longer. */
export const TERMINATE_DEADLINE_MS = 8000;

interface Proc {
  pid: number;
  ppid: number;
  /** Creation time in ms since the epoch; with the pid it identifies one process even after the pid is reused. */
  start: number;
}

/**
 * The processes below `root` according to `procs`, plus `known` ones. A process belongs to the tree when its parent is
 * in the tree and it was not created before that parent, which keeps a reused pid from pulling in a stranger.
 * Returns pid → creation time.
 */
export function descendantsOf(root: number, procs: readonly Proc[], known: ReadonlyMap<number, number> = new Map()): Map<number, number> {
  const tree = new Map<number, number>(known);
  const rootProc = procs.find((p) => p.pid === root && (tree.get(root) === undefined || tree.get(root) === p.start));
  if (rootProc) tree.set(root, rootProc.start);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      const parentStart = tree.get(p.ppid);
      if (parentStart === undefined || p.start < parentStart) continue;
      if (tree.get(p.pid) === p.start) continue;
      if (tree.has(p.pid) && tree.get(p.pid) !== p.start) continue; // a different process reusing a known pid
      tree.set(p.pid, p.start);
      grew = true;
    }
  }
  return tree;
}

const LIST_SCRIPT = "Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";

/** Every process on this Windows machine (pid, parent, creation time), or undefined when it cannot be listed. */
function listWindows(timeoutMs: number): Promise<Proc[] | undefined> {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST_SCRIPT], { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(undefined);
      const out: Proc[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^(\d+) (\d+) (\d+)$/.exec(line.trim());
        if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), start: Number(m[3]) });
      }
      resolve(out.length > 0 ? out : undefined);
    });
  });
}

let listRunning: Promise<unknown> | undefined;
let listWaiting: Promise<Proc[] | undefined> | undefined;

/**
 * One PowerShell listing at a time. A caller never gets a listing that began before it asked: callers that arrive while one is
 * running share the next one, which starts after they arrived. Many trees stopped together (kernels at deactivation) therefore
 * cost a few listings instead of one slow PowerShell each, which used to push every one of them past its deadline.
 */
function listWindowsBatched(timeoutMs: number): Promise<Proc[] | undefined> {
  if (listWaiting) return listWaiting;
  const run = (): Promise<Proc[] | undefined> => {
    const p = listWindows(timeoutMs);
    const tracked: Promise<unknown> = p.finally(() => {
      if (listRunning === tracked) listRunning = undefined;
    });
    listRunning = tracked;
    return p;
  };
  if (listRunning === undefined) return run();
  listWaiting = listRunning.then(() => {
    listWaiting = undefined;
    return run();
  });
  return listWaiting;
}

function taskkill(args: string[], timeoutMs: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile("taskkill", args, { windowsHide: true, timeout: timeoutMs }, (err) => {
      if (!err) return resolve(0);
      const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
      resolve(typeof code === "number" ? code : undefined);
    });
  });
}

async function terminateWindows(pid: number, deadline: number): Promise<Termination> {
  const left = (): number => Math.max(1000, deadline - Date.now());
  // The tree as it is before the kill: the descendants that the kill must remove, each with its creation time.
  const before = await listWindowsBatched(left());
  const known = before ? descendantsOf(pid, before) : new Map<number, number>();
  await taskkill(["/PID", String(pid), "/T", "/F"], left());
  if (!before) return { outcome: "unknown", survivors: 0, method: "taskkill" };
  for (;;) {
    const now = await listWindowsBatched(left());
    if (!now) return { outcome: "unknown", survivors: 0, method: "taskkill" };
    // Still running: known members (same pid and creation time) and anything they have started since.
    const grown = descendantsOf(pid, now, known);
    const alive = [...grown].filter(([p, start]) => now.some((q) => q.pid === p && q.start === start));
    if (alive.length === 0) return { outcome: "gone", survivors: 0, method: "taskkill" };
    if (Date.now() >= deadline) return { outcome: "survivors", survivors: alive.length, method: "taskkill" };
    // Only processes proven to descend from the one CodeMCP started are ever killed here.
    await Promise.all(alive.map(([p]) => taskkill(["/PID", String(p), "/F"], left())));
    await sleep(150);
    for (const [p, start] of grown) known.set(p, start);
  }
}

/** Pids that descend from `pid` (by parent links) right now, taken with `ps`; empty when the listing is unavailable. */
function listPosixDescendants(pid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile("ps", ["-Ao", "pid=,ppid="], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      const children = new Map<number, number[]>();
      for (const line of stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (m) children.set(Number(m[2]), [...(children.get(Number(m[2])) ?? []), Number(m[1])]);
      }
      const out: number[] = [];
      const queue = [...(children.get(pid) ?? [])];
      while (queue.length > 0 && out.length < 4096) {
        const next = queue.shift() as number;
        out.push(next);
        queue.push(...(children.get(next) ?? []));
      }
      resolve(out);
    });
  });
}

const aliveNow = (p: number): boolean => {
  try {
    process.kill(p, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function terminatePosix(pid: number, deadline: number): Promise<Termination> {
  // Programs that put themselves in their own session or group (the embedded shell's externals do) are not reached by
  // the group signal, so the descendants are listed first and signalled by pid as well.
  const known = await listPosixDescendants(pid);
  let group = true;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    group = false;
    if ((e as NodeJS.ErrnoException).code === "EPERM") return { outcome: "unknown", survivors: 0, method: "process-group" };
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  for (const p of known) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  const probe = (): "alive" | "gone" | "unknown" => {
    if (known.some(aliveNow)) return "alive";
    try {
      process.kill(group ? -pid : pid, 0);
      return "alive";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
    }
  };
  for (;;) {
    const s = probe();
    if (s === "gone") return { outcome: "gone", survivors: 0, method: "process-group" };
    if (s === "unknown") return { outcome: "unknown", survivors: 0, method: "process-group" };
    if (Date.now() >= deadline) return { outcome: "survivors", survivors: 1, method: "process-group" };
    await sleep(25);
  }
}

/**
 * Kills the process `pid` (which CodeMCP started) and everything it started, then proves the outcome instead of assuming
 * it: Unix signals the process group and probes it until it no longer exists; Windows lists the tree before the kill,
 * runs `taskkill /T /F`, and re-lists until none of the known processes (matched by pid and creation time, so a reused
 * pid is never mistaken) nor anything they started is left, retrying the survivors. Bounded by `deadlineMs`.
 */
export function terminateTree(pid: number, deadlineMs = TERMINATE_DEADLINE_MS): Promise<Termination> {
  const deadline = Date.now() + deadlineMs;
  return process.platform === "win32" ? terminateWindows(pid, deadline) : terminatePosix(pid, deadline);
}
