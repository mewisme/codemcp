import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { Socket } from "node:net";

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
  /**
   * What a later check can look at again (never shown to callers): the processes of the tree that were identified (pid, and on
   * Windows the creation time that tells one from a reused pid) and whether Unix signalled a process group.
   */
  members?: readonly { pid: number; start?: number }[];
  group?: boolean;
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

/** A process of a tree: its pid and the creation time that tells it from a later process with the same pid. */
export type TreeMember = { pid: number; start?: number };

/**
 * The process a tree starts from, with what tells it from a stranger that got the same pid later. Node keeps the process
 * handle until it reports the exit, and a pid is not reused while a handle is open: until `exitedAt` is set the pid is
 * certainly this process, and from then on it may be anybody's.
 */
export interface TreeRoot {
  readonly pid: number;
  /** Taken right before the spawn. */
  readonly spawnedAt: number;
  exitedAt: number | undefined;
}

/** Follows a child from right after its spawn; undefined when it was not started. */
export function trackRoot(child: ChildProcess, spawnedAt: number): TreeRoot | undefined {
  if (child.pid === undefined) return undefined;
  const root: TreeRoot = { pid: child.pid, spawnedAt, exitedAt: undefined };
  child.once("exit", () => {
    root.exitedAt = Date.now();
  });
  return root;
}

/** Windows stamps a process with a clock that ticks every 16 ms, so its creation can read slightly earlier than the call that spawned it. */
const CLOCK_TICK_MS = 20;

/**
 * The tree of `root` in a listing. When the root has already ended, its remaining children are found by the parent pid they
 * still carry, as long as they were created while the root ran: anything older or newer belongs to another process that had the pid.
 */
export function treeOf(root: TreeRoot, procs: readonly Proc[]): Map<number, number> {
  const own = (p: Proc): boolean => root.exitedAt === undefined || (p.start >= root.spawnedAt - CLOCK_TICK_MS && p.start <= root.exitedAt);
  const self = procs.find((p) => p.pid === root.pid && own(p));
  const seeds = self ? [self] : procs.filter((p) => p.ppid === root.pid && p.pid !== root.pid && p.start >= root.spawnedAt - CLOCK_TICK_MS && own(p));
  return descendantsOf(root.pid, procs, new Map(seeds.map((p) => [p.pid, p.start])));
}

/**
 * The processes below `root` according to `procs`. With `known` the tree is what is already known of it (the root's pid alone
 * proves nothing any more) and what those processes started. A process belongs to the tree when its parent is in the tree and
 * it was created while that parent had the pid, which keeps a reused pid from pulling in a stranger. Returns pid → creation time.
 */
export function descendantsOf(root: number, procs: readonly Proc[], known?: ReadonlyMap<number, number>): Map<number, number> {
  const tree = new Map<number, number>(known);
  const now = new Map(procs.map((p) => [p.pid, p.start]));
  const rootStart = now.get(root);
  if (known === undefined && rootStart !== undefined) tree.set(root, rootStart);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      const parentStart = tree.get(p.ppid);
      if (parentStart === undefined || p.start < parentStart) continue;
      const holder = now.get(p.ppid);
      if (holder !== undefined && holder !== parentStart && p.start >= holder) continue; // the child of a stranger that reused the parent's pid
      if (tree.get(p.pid) === p.start) continue;
      if (tree.has(p.pid) && tree.get(p.pid) !== p.start) continue; // a different process reusing a known pid
      tree.set(p.pid, p.start);
      grew = true;
    }
  }
  return tree;
}

const LIST_SCRIPT = "Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";

function parseListing(stdout: string): Proc[] | undefined {
  const out: Proc[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\d+) (\d+)$/.exec(line.trim());
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), start: Number(m[3]) });
  }
  return out.length > 0 ? out : undefined;
}

/** One cold PowerShell per listing (about a second of start-up each); the fallback when the resident lister is unusable. */
function listWindowsOnce(timeoutMs: number): Promise<Proc[] | undefined> {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST_SCRIPT], { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? undefined : parseListing(stdout)));
  });
}

/**
 * A resident PowerShell that answers one listing per request line. Its start-up is paid once; a warm listing takes about a
 * fifth of a cold one, which keeps a termination (list, kill, list) inside its deadline when many run together. It is closed
 * after {@link LISTER_IDLE_MS} without use and never keeps the host alive.
 */
const LISTER_IDLE_MS = 20_000;
const LISTER_LOOP = "$ErrorActionPreference='SilentlyContinue';while($null -ne ($l=[Console]::In.ReadLine())){Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate|ForEach-Object{if($_.CreationDate){[Console]::Out.WriteLine($_.ProcessId.ToString()+' '+$_.ParentProcessId+' '+[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds())}};[Console]::Out.WriteLine('END '+$l)}";

interface Lister {
  child: ChildProcess;
  idle: NodeJS.Timeout | undefined;
  /** The single request in flight (requests are serialised by {@link listWindowsBatched}). */
  pending: { id: number; text: string; settle: (r: Proc[] | undefined) => void } | undefined;
  nextId: number;
}

let lister: Lister | undefined;

function closeLister(l: Lister): void {
  if (lister === l) lister = undefined;
  clearTimeout(l.idle);
  const p = l.pending;
  l.pending = undefined;
  p?.settle(undefined);
  l.child.stdin?.destroy();
  l.child.kill();
}

function startLister(): Lister | undefined {
  let child: ChildProcess;
  try {
    child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", LISTER_LOOP], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
  const l: Lister = { child, idle: undefined, pending: undefined, nextId: 1 };
  child.unref();
  (child.stdout as Socket | null)?.unref();
  (child.stdin as Socket | null)?.unref();
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    const p = l.pending;
    if (!p) return;
    p.text += chunk;
    const m = new RegExp(`^END ${p.id}\\r?\\n`, "m").exec(p.text);
    if (!m) return;
    l.pending = undefined;
    p.settle(parseListing(p.text.slice(0, m.index)));
  });
  child.stdin?.on("error", () => undefined);
  child.on("error", () => closeLister(l));
  child.on("close", () => closeLister(l));
  return l;
}

/** A listing from the resident lister, or undefined when it failed or timed out (it is then discarded, never reused half-read). */
function listWindowsResident(timeoutMs: number): Promise<Proc[] | undefined> {
  return new Promise((resolve) => {
    const l = (lister ??= startLister());
    if (!l?.child.stdin?.writable) return resolve(undefined);
    clearTimeout(l.idle);
    const id = l.nextId++;
    const timer = setTimeout(() => closeLister(l), timeoutMs);
    l.pending = {
      id,
      text: "",
      settle: (r) => {
        clearTimeout(timer);
        if (lister === l) l.idle = setTimeout(() => closeLister(l), LISTER_IDLE_MS).unref();
        resolve(r);
      },
    };
    l.child.stdin.write(`${id}\n`, (e) => {
      if (e) closeLister(l);
    });
  });
}

/** A listing gets at least this long, also when its caller's budget is used up. */
const LIST_MIN_MS = 1000;
/** Pause before a listing that failed early (PowerShell could not start or died) is tried again. */
const LIST_RETRY_MS = 250;

/** Every process on this Windows machine (pid, parent, creation time); undefined only when it could not be listed until `deadline`. */
async function listWindows(deadline: number): Promise<Proc[] | undefined> {
  for (let left = Math.max(LIST_MIN_MS, deadline - Date.now()); left > 0; left = deadline - Date.now()) {
    const r = await listWindowsResident(left);
    if (r) return r;
    left = deadline - Date.now();
    const cold = left >= 1500 ? await listWindowsOnce(left) : undefined;
    if (cold) return cold;
    await sleep(LIST_RETRY_MS);
  }
  return undefined;
}

let listRunning: Promise<unknown> | undefined;
/** The listing that starts when the running one ends; it may take as long as the most patient of its callers allows. */
let listNext: { deadline: number; result: Promise<Proc[] | undefined> } | undefined;

/**
 * One PowerShell listing at a time. A caller never gets a listing that began before it asked: callers that arrive while one is
 * running share the next one, which starts after they arrived. Many trees stopped together (kernels at deactivation) therefore
 * cost a few listings instead of one slow PowerShell each, which used to push every one of them past its deadline.
 */
function listWindowsBatched(deadline: number): Promise<Proc[] | undefined> {
  const run = (until: number): Promise<Proc[] | undefined> => {
    const p = listWindows(until);
    const tracked: Promise<unknown> = p.finally(() => {
      if (listRunning === tracked) listRunning = undefined;
    });
    listRunning = tracked;
    return p;
  };
  if (listNext === undefined && listRunning === undefined) return run(deadline);
  const next: NonNullable<typeof listNext> = listNext ?? {
    deadline,
    result: (listRunning ?? Promise.resolve()).then(() => {
      listNext = undefined;
      return run(next.deadline);
    }),
  };
  next.deadline = Math.max(next.deadline, deadline);
  listNext = next;
  // The shared listing may be allowed to take longer than this caller can wait.
  return Promise.race([next.result, sleep(Math.max(LIST_MIN_MS, deadline - Date.now())).then(() => undefined)]);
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

const membersOf = (tree: ReadonlyMap<number, number>): TreeMember[] => [...tree].map(([pid, start]) => ({ pid, start }));

/**
 * The members of a tree right now, for a later {@link terminateTree}: asked for before a root is told to wind down, because
 * a process whose parents have all ended cannot be traced to the root any more. Undefined when the tree could not be looked at:
 * the listing failed or, on Unix, the root had ended already, which hands its children to another parent.
 */
export async function treeMembers(root: TreeRoot, timeoutMs: number): Promise<readonly TreeMember[] | undefined> {
  if (process.platform === "win32") {
    const procs = await listWindowsBatched(Date.now() + timeoutMs);
    return procs && membersOf(treeOf(root, procs));
  }
  const procs = await listPosixTree(timeoutMs);
  return root.exitedAt === undefined && procs?.some((p) => p.pid === root.pid) ? membersOf(descendantsOf(root.pid, procs)) : undefined;
}

/** How long killed processes may take to end before the machine is listed again. */
const EXIT_WAIT_MS = 2000;

/** Whether some process has this pid now; asked in this process, so it costs nothing on a loaded machine. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Ends one process without starting another for it; `taskkill` is asked only when this process may not. */
async function killWindows(pid: number, timeoutMs: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") await taskkill(["/PID", String(pid), "/F"], timeoutMs);
  }
}

/**
 * Lists, kills what belongs to the tree, waits for it to end and lists again until nothing of it is found. Killing and waiting
 * happen in this process: on a loaded machine each helper program takes seconds, and the budget is needed for the listings that
 * prove the outcome. `seen`: members identified earlier. `rootToo` is false for a retry, which looks only at those and never at the root's pid.
 */
async function terminateWindows(target: number | TreeRoot, deadline: number, seen: readonly TreeMember[], rootToo: boolean): Promise<Termination> {
  const left = (): number => Math.max(1000, deadline - Date.now());
  const root = typeof target === "number" ? undefined : target;
  const pid = root?.pid ?? (target as number);
  let known = new Map(seen.flatMap((m): [number, number][] => (m.start === undefined ? [] : [[m.pid, m.start]])));
  /** Members that had ended before the listing being looked at began: a process on its way out may still be listed. */
  const ended = new Set<number>();
  for (let first = true; ; first = false) {
    const now = await listWindowsBatched(deadline);
    // Asked at the last moment: once the root has ended its pid may be a stranger's, and only identified members are killed.
    const rootRuns = first && rootToo && (root === undefined || root.exitedAt === undefined);
    if (!now) {
      if (rootRuns) await taskkill(["/PID", String(pid), "/T", "/F"], left());
      return { outcome: "unknown", survivors: 0, method: "taskkill", members: membersOf(known) };
    }
    if (first && rootToo) {
      // A bare pid that no longer runs says nothing about when it ran, so processes that name it as their parent may be anybody's:
      // they are neither killed nor called gone.
      if (root === undefined && !now.some((p) => p.pid === pid)) return { outcome: now.some((p) => p.ppid === pid) ? "unknown" : "gone", survivors: 0, method: "taskkill" };
      for (const [p, start] of root ? treeOf(root, now) : descendantsOf(pid, now)) known.set(p, start);
    }
    // Still running: known members (same pid and creation time) and anything they have started since.
    known = descendantsOf(pid, now, known);
    const starts = new Map(now.map((p) => [p.pid, p.start]));
    const alive = [...known].filter(([p, start]) => starts.get(p) === start && !ended.has(p));
    if (alive.length === 0 && !rootRuns) return { outcome: "gone", survivors: 0, method: "taskkill" };
    if (!first && Date.now() >= deadline) return { outcome: "survivors", survivors: alive.length, method: "taskkill", members: membersOf(new Map(alive)) };
    // Only the root while its handle is held and processes proven to descend from it are ever killed here, parents first.
    const targets = [...new Set([...(rootRuns ? [pid] : []), ...alive.map(([p]) => p).filter((p) => p !== pid || root?.exitedAt === undefined)])];
    await Promise.all(targets.map((p) => killWindows(p, left())));
    for (const end = Date.now() + Math.min(EXIT_WAIT_MS, left()); targets.some(isRunning) && Date.now() < end; ) await sleep(25);
    for (const p of targets) if (!isRunning(p)) ended.add(p);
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

/** Every process but zombies (pid, parent, creation time in whole seconds) from `ps`; undefined when it cannot be listed. */
function listPosixTree(timeoutMs: number): Promise<Proc[] | undefined> {
  return new Promise((resolve) => {
    execFile("ps", ["-Ao", "pid=,ppid=,stat=,lstart="], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } }, (err, stdout) => {
      if (err) return resolve(undefined);
      const out: Proc[] = [];
      for (const line of stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
        const start = m ? Date.parse(m[4] as string) : NaN;
        if (m && !(m[3] as string).startsWith("Z") && !Number.isNaN(start)) out.push({ pid: Number(m[1]), ppid: Number(m[2]), start });
      }
      resolve(out.length > 0 ? out : undefined);
    });
  });
}

/** `ps` derives a creation time from the boot time, which two calls may round differently. */
const PS_START_SLACK_MS = 2000;

/** The pids in `seen` that are still the same processes. */
async function stillThere(seen: readonly TreeMember[]): Promise<number[]> {
  if (seen.length === 0) return [];
  const now = new Map((await listPosixTree(3000))?.map((p) => [p.pid, p.start]));
  return seen.filter((m) => Math.abs((now.get(m.pid) ?? NaN) - (m.start ?? NaN)) <= PS_START_SLACK_MS).map((m) => m.pid);
}

/** `pid` → `{pgid, zombie}` for every process, from `ps` (the same field names on procps and BSD/Darwin); undefined when it cannot be listed. */
function listPosixStates(): Promise<Map<number, { pgid: number; zombie: boolean }> | undefined> {
  return new Promise((resolve) => {
    execFile("ps", ["-Ao", "pid=,pgid=,stat="], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(undefined);
      const out = new Map<number, { pgid: number; zombie: boolean }>();
      for (const line of stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
        if (m) out.set(Number(m[1]), { pgid: Number(m[2]), zombie: (m[3] as string).startsWith("Z") });
      }
      resolve(out.size > 0 ? out : undefined);
    });
  });
}

type Probe = "alive" | "gone" | "unknown";

const ZOMBIE_LOOK_MS = 250;

/**
 * Whether the group `pid` (when `group`) or the process itself and the `known` descendants still run. `kill(…, 0)` answers
 * ESRCH for what is gone and success for what runs, but a zombie that nobody has reaped yet (and is dead for every purpose
 * here) answers success on Linux and EPERM on macOS, as does a process of another user. So `ps` decides: only zombies or
 * nothing → gone; a running member that we may not signal → unknown (it is not ours to kill). Without `ps` a success means
 * alive and EPERM unknown. With `quick` a success is alive at once, which spares a caller that asks again the `ps`.
 */
async function probePosix(pid: number, group: boolean, known: readonly number[], quick = false): Promise<Probe> {
  let denied = false;
  let answered = false;
  const targets = [...known, group ? -pid : pid];
  for (const t of targets) {
    try {
      process.kill(t, 0);
      if (quick) return "alive";
      answered = true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPERM") denied = true;
      else if (code !== "ESRCH") return "unknown";
    }
  }
  if (!denied && !answered) return "gone";
  const running = answered ? "alive" : "unknown";
  const states = await listPosixStates();
  if (!states) return running;
  for (const [p, s] of states) if (!s.zombie && (p === pid || (group && s.pgid === pid) || known.includes(p))) return running;
  return "gone";
}

async function terminatePosix(pid: number, deadline: number, seen: readonly TreeMember[]): Promise<Termination> {
  // Programs that put themselves in their own session or group (the embedded shell's externals do) are not reached by
  // the group signal, so the descendants are listed first and signalled by pid as well.
  const known = [...new Set([...(await listPosixDescendants(pid)), ...(await stillThere(seen.filter((m) => m.pid !== pid)))])];
  let group = true;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // EPERM: only zombies are left in the group (macOS) or it is not ours; the probe tells which.
    group = code === "EPERM";
    if (!group) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  for (const p of known) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  // What was killed is normally gone within a few probes. What still answers after that is looked at with `ps`, now and then.
  let lookAt = Date.now() + ZOMBIE_LOOK_MS;
  for (;;) {
    const quick = Date.now() < Math.min(lookAt, deadline);
    const s = await probePosix(pid, group, known, quick);
    if (!quick) lookAt = Date.now() + ZOMBIE_LOOK_MS;
    const members = { members: known.map((p) => ({ pid: p })), group };
    if (s === "gone") return { outcome: "gone", survivors: 0, method: "process-group" };
    if (s === "unknown") return { outcome: "unknown", survivors: 0, method: "process-group", ...members };
    if (Date.now() >= deadline) return { outcome: "survivors", survivors: 1, method: "process-group", ...members };
    await sleep(25);
  }
}

/**
 * Kills the process `target` (which CodeMCP started) and everything it started, then proves the outcome instead of assuming
 * it: Unix signals the process group and probes it until it no longer exists; Windows lists the tree, kills its members
 * and re-lists until none of the known processes (matched by pid and creation time, so a reused
 * pid is never mistaken) nor anything they started is left, retrying the survivors. Bounded by `deadlineMs`.
 *
 * Whoever holds the child passes its {@link TreeRoot}: a root that has already ended is then not killed by its pid, and what
 * it left running is still found. A bare pid is only for a process known to run. `seen` adds members identified earlier.
 */
export function terminateTree(target: number | TreeRoot, deadlineMs = TERMINATE_DEADLINE_MS, seen: readonly TreeMember[] = []): Promise<Termination> {
  const deadline = Date.now() + deadlineMs;
  if (process.platform === "win32") return terminateWindows(target, deadline, seen, true);
  return terminatePosix(typeof target === "number" ? target : target.pid, deadline, seen);
}

/**
 * Looks at a tree again after {@link terminateTree} could not prove it gone. It never signals a bare pid, which may have been
 * reused since: Windows kills only the members identified earlier (pid and creation time must still match) and verifies; Unix
 * probes the group and the identified members without signalling. `prior` carries what the first attempt recorded.
 */
export async function retryTermination(pid: number, prior: Termination, deadlineMs = TERMINATE_DEADLINE_MS): Promise<Termination> {
  // Nothing identified earlier means nothing can be looked at safely: a bare pid may have been reused, so the answer stands.
  if ((prior.members?.length ?? 0) === 0 && (process.platform === "win32" || prior.group === undefined)) return prior;
  const deadline = Date.now() + deadlineMs;
  if (process.platform === "win32") return terminateWindows(pid, deadline, prior.members ?? [], false);
  const known = (prior.members ?? []).map((m) => m.pid);
  const group = prior.group ?? true;
  const s = await probePosix(pid, group, known);
  if (s === "gone") return { outcome: "gone", survivors: 0, method: "process-group" };
  return { outcome: s === "alive" ? "survivors" : "unknown", survivors: s === "alive" ? 1 : 0, method: "process-group", members: known.map((p) => ({ pid: p })), group };
}
