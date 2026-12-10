// The Eval worker that runs inside Bun (a separate process started by the extension host as `<managed bun> worker.js`).
// It is bundled to dist/eval/bun-worker.js and has no imports from the rest of the extension.
//
// Control channel: Bun's child_process IPC (`serialization: "json"`). Every message is ONE STRING holding one NDJSON frame
// `{"v":1,"n":<nonce>,"q":<seq>,"t":<type>, ...}` (the codec of eval/frames.ts). The nonce is not in argv or the environment: the
// host sends it in the first `hello` frame and this module keeps it in a closure. `process.send` is removed from the process
// object before any cell runs, user output goes through frames that this module builds, and raw stdout/stderr of the process are
// separate pipes the host never parses as frames. A cell is arbitrary code in this process, so it can still tear down the channel
// (for example by writing garbage to the IPC descriptor); the host then reports the kernel as died. It cannot forge a valid frame
// without the nonce, which only this closure holds. This is not a sandbox.
import { Console } from "node:console";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Writable } from "node:stream";
import * as util from "node:util";
import * as vm from "node:vm";

interface BunTranspiler {
  transformSync(code: string): string;
}
interface BunApi {
  version: string;
  Transpiler: new (options: { loader: "ts" | "js"; replMode: boolean }) => BunTranspiler;
  resolveSync(specifier: string, from: string): string;
  plugin(plugin: {
    name: string;
    setup(build: { onResolve(filter: { filter: RegExp }, cb: (args: { path: string; importer: string }) => { path: string } | undefined): void }): void;
  }): void;
}
declare const Bun: BunApi;

const FRAME_VERSION = 1;
const MAX_DEPTH = 32;

interface HostFrame {
  v: number;
  n: string;
  q: number;
  t: string;
  [key: string]: unknown;
}

type Stream = "stdout" | "stderr";
type DisplayType = "text" | "json" | "markdown" | "table" | "image";
interface Display {
  type: DisplayType;
  data?: unknown;
  mime?: string;
  title?: string;
}

interface Limits {
  maxFrameBytes: number;
  maxOutputBytes: number;
  pkgDir: string;
}

interface ActiveCell {
  id: string;
  number: number;
  aborted: boolean;
  abort: (reason: Error) => void;
  used: number;
  dropped: number;
  truncated: boolean;
  fail: (e: unknown) => void;
  restart: boolean;
}

const channel = process.send?.bind(process);
if (!channel) throw new Error("the Eval worker must be started with an IPC channel");
const send: (message: string, cb: () => void) => unknown = channel;
// The only reference to the channel lives in this module's closure.
Reflect.deleteProperty(process, "send");
delete process.env["NODE_CHANNEL_FD"];
delete process.env["NODE_CHANNEL_SERIALIZATION_MODE"];

let nonce: string | undefined;
let limits: Limits | undefined;
let inSeq = 0;
let outSeq = 0;
let outstanding = 0;
let cellCounter = 0;
let active: ActiveCell | undefined;
const sources = new Map<number, { src: string; out: string; ext: string }>();
let sourceBytes = 0;
const lineMaps = new Map<number, (line: number) => number>();
const waiters = new Set<() => void>();
const toolPending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
let toolCounter = 0;

const HIGH_WATER = 1024 * 1024;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

function frame(type: string, body: Record<string, unknown>, done?: () => void): void {
  if (nonce === undefined) return;
  const text = JSON.stringify({ ...body, v: FRAME_VERSION, n: nonce, q: ++outSeq, t: type });
  outstanding += text.length;
  send(text, () => {
    outstanding -= text.length;
    if (outstanding < HIGH_WATER) for (const w of [...waiters]) w();
    done?.();
  });
}

// ---- output ----------------------------------------------------------------------------------------------------------------

function emit(stream: Stream, text: string, done?: () => void): void {
  const cell = active;
  if (cell && limits) {
    const bytes = Buffer.byteLength(text);
    if (cell.used + bytes > limits.maxOutputBytes) {
      const room = Math.max(0, limits.maxOutputBytes - cell.used);
      const keep = room > 0 ? Buffer.from(text).subarray(0, room).toString("utf8") : "";
      cell.dropped += bytes - Buffer.byteLength(keep);
      cell.used = limits.maxOutputBytes;
      text = keep;
      if (!cell.truncated) {
        cell.truncated = true;
        frame("status", { c: cell.id, op: "output-truncated", message: `Output of this cell is limited to ${limits.maxOutputBytes} bytes; the rest is dropped.` });
      }
    } else cell.used += bytes;
  }
  if (text.length === 0) {
    done?.();
    return;
  }
  // JSON escaping can multiply a character by six; chunks keep every frame far below the limit.
  const chunk = Math.max(256, Math.floor((limits?.maxFrameBytes ?? 65536) / 8));
  for (let i = 0; i < text.length; i += chunk) {
    const last = i + chunk >= text.length;
    frame(stream, { c: cell?.id ?? null, text: text.slice(i, i + chunk) }, last ? done : undefined);
  }
}

function chunkText(c: unknown, enc?: unknown): string {
  if (typeof c === "string") return c;
  if (c instanceof Uint8Array) return Buffer.from(c.buffer, c.byteOffset, c.byteLength).toString(typeof enc === "string" ? (enc as BufferEncoding) : "utf8");
  return String(c);
}

/** A stream whose `write` emits the frame synchronously, so console output keeps its order relative to the cell's end. */
class FrameStream extends Writable {
  constructor(private readonly stream: Stream) {
    super();
  }

  override write(chunk: unknown, enc?: unknown, cb?: unknown): boolean {
    const callback = typeof enc === "function" ? enc : typeof cb === "function" ? cb : undefined;
    emit(this.stream, chunkText(chunk, enc), callback as (() => void) | undefined);
    return outstanding < HIGH_WATER;
  }
}

function patchStdio(): void {
  for (const [name, stream] of [["stdout", "stdout"], ["stderr", "stderr"]] as const) {
    const target = process[name];
    const write = (chunk: unknown, enc?: unknown, cb?: unknown): boolean => {
      const callback = typeof enc === "function" ? enc : typeof cb === "function" ? cb : undefined;
      emit(stream, chunkText(chunk, enc), callback as (() => void) | undefined);
      return outstanding < HIGH_WATER;
    };
    Object.defineProperty(target, "write", { value: write, configurable: true, writable: true });
    waiters.add(() => {
      if (outstanding < HIGH_WATER) target.emit("drain");
    });
  }
  const framed = new Console({ stdout: new FrameStream("stdout"), stderr: new FrameStream("stderr"), colorMode: false });
  globalThis.console = framed;
}

// ---- values -----------------------------------------------------------------------------------------------------------------

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

/** A JSON-safe copy of a plain value tree, or undefined when it is not made of plain data within the budget. */
function jsonSafe(v: unknown, depth: number, budget: { n: number }, seen: Set<unknown>): unknown {
  if (++budget.n > 20000 || depth > 12) throw new RangeError("too large");
  switch (typeof v) {
    case "string":
    case "boolean":
      return v;
    case "number":
      return Number.isFinite(v) ? v : String(v);
    case "bigint":
      return `${v}n`;
    case "undefined":
      return null;
    case "object": {
      if (v === null) return null;
      if (seen.has(v)) throw new TypeError("circular");
      if (Array.isArray(v)) {
        seen.add(v);
        const a = v.map((x) => jsonSafe(x, depth + 1, budget, seen));
        seen.delete(v);
        return a;
      }
      if (!isPlain(v)) throw new TypeError("not plain");
      seen.add(v);
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) o[k] = jsonSafe(x, depth + 1, budget, seen);
      seen.delete(v);
      return o;
    }
    default:
      throw new TypeError("not data");
  }
}

const scalar = (x: unknown): boolean => x === null || ["string", "number", "boolean", "bigint", "undefined"].includes(typeof x);

function bytesText(v: Uint8Array | ArrayBuffer): string {
  const b = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
  const head = Buffer.from(b.buffer, b.byteOffset, Math.min(b.byteLength, 32)).toString("hex").replace(/(..)/g, "$1 ").trim();
  return `${v.constructor.name}(${b.byteLength}) ${head}${b.byteLength > 32 ? " ..." : ""}`;
}

function toDisplay(v: unknown): Display | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") return { type: "text", data: v };
  if (v instanceof Uint8Array || v instanceof ArrayBuffer) return { type: "text", data: bytesText(v) };
  if (Array.isArray(v) && v.length > 0 && v.length <= 1000 && v.every((r) => isPlain(r) && Object.values(r).every(scalar))) {
    const columns: string[] = [];
    for (const r of v as Record<string, unknown>[]) for (const k of Object.keys(r)) if (!columns.includes(k)) columns.push(k);
    if (columns.length > 0 && columns.length <= 64) {
      return { type: "table", data: { columns, rows: (v as Record<string, unknown>[]).map((r) => columns.map((c) => (typeof r[c] === "bigint" ? `${String(r[c])}n` : (r[c] ?? null)))) } };
    }
  }
  if (Array.isArray(v) || isPlain(v)) {
    try {
      return { type: "json", data: jsonSafe(v, 0, { n: 0 }, new Set()) };
    } catch {
      /* not plain data: shown as text below */
    }
  }
  return { type: "text", data: util.inspect(v, { depth: 4, maxArrayLength: 100, maxStringLength: 10000, breakLength: 100 }) };
}

function sendDisplay(d: Display): void {
  const cell = active;
  const text = JSON.stringify({ c: cell?.id ?? null, d });
  if (limits && text.length > limits.maxFrameBytes / 2) {
    emit("stderr", `[display of type ${d.type} dropped: ${text.length} bytes exceeds the ${Math.floor(limits.maxFrameBytes / 2)} byte limit; write it to a file instead]\n`);
    return;
  }
  frame("display", { c: cell?.id ?? null, d });
}

const display = {
  text: (data: unknown, title?: string): void => sendDisplay({ type: "text", data: String(data), ...(title ? { title } : {}) }),
  markdown: (data: unknown, title?: string): void => sendDisplay({ type: "markdown", data: String(data), ...(title ? { title } : {}) }),
  json: (data: unknown, title?: string): void => {
    let safe: unknown;
    try {
      safe = jsonSafe(data, 0, { n: 0 }, new Set());
    } catch {
      throw new TypeError("display.json needs plain JSON-like data (objects, arrays, scalars) that is not circular or huge");
    }
    sendDisplay({ type: "json", data: safe, ...(title ? { title } : {}) });
  },
  table: (rows: unknown, title?: string): void => {
    const d = Array.isArray(rows) ? toDisplay(rows) : undefined;
    if (d?.type !== "table") throw new TypeError("display.table needs a non-empty array of flat objects");
    sendDisplay({ ...d, ...(title ? { title } : {}) });
  },
  image: (data: Uint8Array | ArrayBuffer | string, mime = "image/png", title?: string): void => {
    let b64: string;
    if (typeof data === "string") b64 = data;
    else {
      const b = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      b64 = Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");
    }
    sendDisplay({ type: "image", mime, data: b64, ...(title ? { title } : {}) });
  },
};

// ---- errors and stack mapping --------------------------------------------------------------------------------------------------

function tokens(text: string, skipPreamble: boolean): { t: string[]; line: number[] } {
  const lines = text.split("\n");
  let first = 0;
  if (skipPreamble) while (first < lines.length && /^var /.test(lines[first] ?? "")) first++;
  const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`|[A-Za-z_$][\w$]*|\d[\w.]*/g;
  const body = lines.slice(first).join("\n");
  const t: string[] = [];
  const line: number[] = [];
  let ln = first + 1;
  let last = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    for (let i = last; i < m.index; i++) if (body.charCodeAt(i) === 10) ln++;
    last = m.index;
    const s = m[0];
    if (s.startsWith("//") || s.startsWith("/*")) continue;
    if (s === "__proto__") continue;
    t.push(/^["'`]/.test(s) ? `s:${s.slice(1, -1)}` : s);
    line.push(ln);
    let nl = 0;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) nl++;
    ln += nl;
    last = m.index + s.length;
  }
  return { t, line };
}

/** Maps a line of the transpiled script back to the cell's own source by aligning their tokens. */
function buildLineMap(src: string, out: string): (line: number) => number {
  const a = tokens(src, false);
  const b = tokens(out, true);
  const n = a.t.length;
  const m = b.t.length;
  const outLines = out.split("\n").length;
  const identity = (l: number): number => l;
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > 12_000_000) return identity;
  const w = m + 1;
  const table = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] = a.t[i] === b.t[j] ? Math.min(65535, (table[(i + 1) * w + j + 1] ?? 0) + 1) : Math.max(table[(i + 1) * w + j] ?? 0, table[i * w + j + 1] ?? 0);
    }
  }
  const votes = new Map<number, Map<number, number>>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a.t[i] === b.t[j]) {
      const ol = b.line[j] ?? 1;
      const sl = a.line[i] ?? 1;
      const v = votes.get(ol) ?? new Map<number, number>();
      v.set(sl, (v.get(sl) ?? 0) + 1);
      votes.set(ol, v);
      i++;
      j++;
    } else if ((table[(i + 1) * w + j] ?? 0) >= (table[i * w + j + 1] ?? 0)) i++;
    else j++;
  }
  const map = new Array<number>(outLines + 2).fill(1);
  let carry = 1;
  for (let l = 1; l <= outLines + 1; l++) {
    const v = votes.get(l);
    if (v) {
      let best = carry;
      let count = -1;
      for (const [sl, c] of v) if (c > count || (c === count && sl < best)) [best, count] = [sl, c];
      carry = best;
    }
    map[l] = carry;
  }
  return (line) => map[Math.min(Math.max(line, 1), outLines + 1)] ?? 1;
}

function remember(number: number, src: string, out: string, ext: string): void {
  sources.set(number, { src, out, ext });
  sourceBytes += src.length + out.length;
  for (const k of sources.keys()) {
    if (sourceBytes <= MAX_SOURCE_BYTES || sources.size <= 1) break;
    const old = sources.get(k);
    if (old) sourceBytes -= old.src.length + old.out.length;
    sources.delete(k);
    lineMaps.delete(k);
  }
}

function mapOf(number: number): ((line: number) => number) | undefined {
  let f = lineMaps.get(number);
  if (f) return f;
  const s = sources.get(number);
  if (!s) return undefined;
  f = buildLineMap(s.src, s.out);
  lineMaps.set(number, f);
  return f;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cellFrames(stack: string): string {
  if (!limits) return "";
  const base = escapeRe(path.join(limits.pkgDir, "__cell_"));
  const re = new RegExp(`${base}(\\d+)\\.(ts|js)(?::(\\d+))?(?::\\d+)?`, "g");
  const self = process.argv[1] ?? "";
  const out: string[] = [];
  for (const raw of stack.split("\n")) {
    if (!/^\s+at /.test(raw)) continue;
    if (raw.includes("runInThisContext") || (self && raw.includes(self))) continue;
    out.push(
      raw.replace(re, (_m, n: string, ext: string, l?: string) => {
        const num = Number(n);
        const mapped = l === undefined ? undefined : (mapOf(num)?.(Number(l)) ?? Number(l));
        return `cell-${n}.${ext}${mapped === undefined ? "" : `:${mapped}`}`;
      }),
    );
  }
  return out.join("\n");
}

interface Described {
  name: string;
  message: string;
  traceback: string;
}

function describe(e: unknown, cell?: ActiveCell, ext = "ts"): Described {
  if (e instanceof Error || (typeof e === "object" && e !== null && "message" in e)) {
    const err = e as { name?: unknown; message?: unknown; stack?: unknown; position?: { line?: number; column?: number; lineText?: string } | null };
    let name = typeof err.name === "string" ? err.name : "Error";
    const message = typeof err.message === "string" ? err.message : String(err.message);
    // The transpiler reports syntax errors against the cell's own source.
    if (name === "BuildMessage" || name === "AggregateError" || err.position) {
      name = "SyntaxError";
      const pos = err.position;
      const where = pos?.line ? `cell-${cell?.number ?? "?"}.${ext}:${pos.line}${pos.column ? `:${pos.column}` : ""}` : "";
      const text = pos?.lineText ? `\n    ${pos.lineText}` : "";
      return { name, message, traceback: where ? `    at ${where}${text}` : "" };
    }
    return { name, message, traceback: typeof err.stack === "string" ? cellFrames(err.stack) : "" };
  }
  return { name: "Thrown", message: typeof e === "string" ? e : util.inspect(e, { depth: 2 }), traceback: "" };
}

// ---- execution --------------------------------------------------------------------------------------------------------------

const transpilers: { ts?: BunTranspiler; js?: BunTranspiler } = {};
const transpiler = (lang: "ts" | "js"): BunTranspiler => (transpilers[lang] ??= new Bun.Transpiler({ loader: lang, replMode: true }));

function reply(id: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => toolPending.set(id, { resolve, reject }));
}

/** Installs packages into the managed environment (host side, gated by policy) and makes sure this worker can see them. */
async function installPackages(specs: unknown, opts: unknown): Promise<unknown> {
  const list = Array.isArray(specs) ? specs : [specs];
  if (list.length === 0 || !list.every((s) => typeof s === "string")) throw new TypeError("bun.install needs a package spec or an array of package specs such as 'zod@3'");
  const scripts = typeof opts === "object" && opts !== null && (opts as { scripts?: unknown }).scripts === true;
  const id = `t${++toolCounter}`;
  const pending = reply(id);
  frame("tool_request", { c: active?.id ?? null, id, tool: "package.install", args: { specs: list, scripts } });
  const r = await pending;
  if (r["ok"] !== true) {
    const err = r["error"] as { code?: string; message?: string } | undefined;
    const e = new Error(err?.message ?? "package installation failed");
    e.name = "PackageInstallError";
    throw e;
  }
  const installed = (r["installed"] as { name: string; version: string }[] | undefined) ?? [];
  const updated = new Set((r["updated"] as string[] | undefined) ?? []);
  let restart = false;
  for (const p of installed) {
    if (updated.has(p.name)) {
      restart = true;
      continue;
    }
    try {
      await import(Bun.resolveSync(p.name, limits?.pkgDir ?? process.cwd()));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/cannot find|not found|resolve/i.test(msg)) restart = true;
    }
  }
  if (restart && active) {
    active.restart = true;
    frame("status", { c: active.id, op: "restart-required", message: "A package changed that this worker cannot reload; the worker restarts after this cell and its globals are cleared." });
  }
  return { installed, restartRequired: restart };
}

function installGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  // eslint-disable-next-line no-console
  const print = (...args: unknown[]): void => void console.log(...args);
  g["print"] = print;
  g["log"] = (message: unknown, data?: unknown): void => frame("status", { c: active?.id ?? null, op: "log", message: String(message), ...(data === undefined ? {} : { data: jsonOrString(data) }) });
  g["phase"] = (title: unknown): void => frame("status", { c: active?.id ?? null, op: "phase", message: String(title) });
  g["env"] = (key?: string, value?: string): unknown => {
    if (key === undefined) return { ...process.env };
    if (value !== undefined) process.env[key] = value;
    return process.env[key];
  };
  g["display"] = display;
  g["bun"] = { version: Bun.version, install: installPackages };
  const req = createRequire(path.join(limits?.pkgDir ?? process.cwd(), "__cell_require.js"));
  g["require"] = req;
}

function jsonOrString(v: unknown): unknown {
  try {
    return jsonSafe(v, 0, { n: 0 }, new Set());
  } catch {
    return util.inspect(v, { depth: 2 });
  }
}

function installResolver(): void {
  // Relative specifiers written in a cell resolve against the directory the cell runs in (the cell's own file lives in the managed
  // package directory, which is what makes bare package names resolve there first).
  Bun.plugin({
    name: "codemcp-cells",
    setup(build) {
      build.onResolve({ filter: /^\.{1,2}[\\/]/ }, (args) => {
        if (!args.importer.includes("__cell_")) return undefined;
        try {
          return { path: Bun.resolveSync(args.path, process.cwd()) };
        } catch {
          return undefined;
        }
      });
    },
  });
}

async function runCell(f: HostFrame): Promise<void> {
  const id = String(f["c"]);
  const language = f["language"] === "ts" ? "ts" : "js";
  const code = typeof f["code"] === "string" ? f["code"] : "";
  const cwd = typeof f["cwd"] === "string" ? f["cwd"] : process.cwd();
  const number = ++cellCounter;
  let finished = false;
  let abortReject: (e: Error) => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    abortReject = reject;
  });
  aborted.catch(() => undefined);
  let failNow: (e: unknown) => void = () => undefined;
  const failed = new Promise<never>((_, reject) => {
    failNow = reject;
  });
  failed.catch(() => undefined);
  const cell: ActiveCell = { id, number, aborted: false, abort: (r) => ((cell.aborted = true), abortReject(r)), used: 0, dropped: 0, truncated: false, fail: (e) => failNow(e), restart: false };
  active = cell;
  frame("started", { c: id });
  const done = (state: "completed" | "failed" | "cancelled", error?: Described): void => {
    if (finished) return;
    finished = true;
    if (cell.dropped > 0) frame("status", { c: id, op: "output-dropped", message: `${cell.dropped} bytes of output were dropped`, data: { bytes: cell.dropped } });
    for (const [rid, p] of toolPending) {
      toolPending.delete(rid);
      p.reject(new Error("the cell ended"));
    }
    if (active === cell) active = undefined;
    frame("done", { c: id, state, restart: cell.restart, ...(error ? { error } : {}) });
  };
  try {
    process.chdir(cwd);
  } catch {
    done("failed", { name: "Error", message: "the working directory of the cell cannot be entered", traceback: "" });
    return;
  }
  let outText: string;
  try {
    outText = transpiler(language).transformSync(code);
  } catch (e) {
    done("failed", describe(e, cell, language));
    return;
  }
  remember(number, code, outText, language);
  try {
    const filename = path.join(limits?.pkgDir ?? cwd, `__cell_${number}.${language}`);
    const result = vm.runInThisContext(outText, { filename, importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }) as unknown;
    const wrapped = (await Promise.race([Promise.resolve(result), aborted, failed])) as { value?: unknown } | undefined;
    if (finished) return;
    const shown = toDisplay(wrapped?.value);
    if (shown) sendDisplay(shown);
    done("completed");
  } catch (e) {
    if (finished) return;
    if (cell.aborted) done("cancelled");
    else done("failed", describe(e, cell, language));
  }
}

function onUnhandled(e: unknown): void {
  if (active) {
    active.fail(e);
    return;
  }
  void emit("stderr", `Unhandled error after the cell ended: ${describe(e).message}\n`);
}

// ---- channel --------------------------------------------------------------------------------------------------------------------

function onMessage(m: unknown): void {
  if (typeof m !== "string") process.exit(70);
  let f: HostFrame;
  try {
    f = JSON.parse(m as string) as HostFrame;
  } catch {
    return process.exit(70);
  }
  if (typeof f !== "object" || f === null || f.v !== FRAME_VERSION || typeof f.n !== "string") return process.exit(70);
  if (nonce === undefined) {
    // The first frame carries the nonce; nothing else is accepted before it.
    if (f.t !== "hello" || f.q !== 1 || f.n.length < 16 || typeof f["maxFrameBytes"] !== "number" || typeof f["maxOutputBytes"] !== "number" || typeof f["pkgDir"] !== "string") return process.exit(70);
    nonce = f.n;
    inSeq = 1;
    limits = { maxFrameBytes: f["maxFrameBytes"], maxOutputBytes: f["maxOutputBytes"], pkgDir: f["pkgDir"] };
    patchStdio();
    installResolver();
    installGlobals();
    // The REPL transform keeps declarations alive between cells; a Bun that lacks it is refused by the host.
    let repl = false;
    try {
      repl = /__proto__/.test(new Bun.Transpiler({ loader: "js", replMode: true }).transformSync("1"));
    } catch {
      /* unsupported */
    }
    frame("ready", { bun: Bun.version, protocol: FRAME_VERSION, repl });
    return;
  }
  if (f.n !== nonce || f.q !== inSeq + 1) return process.exit(70);
  inSeq = f.q;
  if (depthExceeded(f)) return process.exit(70);
  switch (f.t) {
    case "execute":
      if (active) {
        frame("done", { c: String(f["c"]), state: "failed", restart: false, error: { name: "Busy", message: "another cell is still running", traceback: "" } });
        return;
      }
      void runCell(f);
      return;
    case "interrupt":
      if (active && active.id === f["c"]) active.abort(new Error("cancelled"));
      return;
    case "tool_reply": {
      const p = toolPending.get(String(f["id"]));
      if (p) {
        toolPending.delete(String(f["id"]));
        p.resolve(f);
      }
      return;
    }
    case "shutdown":
      process.exit(0);
      return;
    default:
      return process.exit(70);
  }
}

function depthExceeded(v: unknown, d = 0): boolean {
  if (d > MAX_DEPTH) return true;
  if (typeof v !== "object" || v === null) return false;
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (depthExceeded(x, d + 1)) return true;
  return false;
}

process.on("message", onMessage);
process.on("disconnect", () => process.exit(1));
process.on("unhandledRejection", onUnhandled);
process.on("uncaughtException", onUnhandled);
