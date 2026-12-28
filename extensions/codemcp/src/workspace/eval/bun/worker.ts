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
import { AsyncLocalStorage } from "node:async_hooks";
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
  summary?: string;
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
  /** Aborted when the cell is stopped or ends: kernel-defined tools running for it see it as their signal. */
  life: AbortController;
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
/** The cell whose code is running, also across its awaits and timers: work a cell left behind is not the work of the next one. */
const cellContext = new AsyncLocalStorage<ActiveCell>();
const waiters = new Set<() => void>();
const toolPending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
let toolCounter = 0;

const HIGH_WATER = 1024 * 1024;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/** Sends one frame. False, and nothing sent, when it is larger than the host accepts: an oversized frame would end the kernel. */
function frame(type: string, body: Record<string, unknown>, done?: () => void): boolean {
  if (nonce === undefined) return true;
  const text = JSON.stringify({ ...body, v: FRAME_VERSION, n: nonce, q: outSeq + 1, t: type });
  const max = limits?.maxFrameBytes ?? Infinity;
  if (text.length * 3 > max && Buffer.byteLength(text) > max) return false;
  outSeq++;
  outstanding += text.length;
  send(text, () => {
    outstanding -= text.length;
    if (outstanding < HIGH_WATER) for (const w of [...waiters]) w();
    done?.();
  });
  return true;
}

const MAX_LOG_CHARS = 2000;
const MAX_PHASE_CHARS = 500;
const MAX_ERROR_CHARS = 8000;
const MAX_TRACEBACK_CHARS = 64 * 1024;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n... [${text.length - max} more characters not shown]`;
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

const TABLE_ROWS = 200;
const TABLE_COLS = 50;

/** The mime type of image bytes by their magic number (png, jpeg, gif, webp), or undefined. */
function sniffImage(b: Uint8Array): string | undefined {
  const at = (i: number, ...v: number[]): boolean => v.every((x, k) => b[i + k] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return "image/gif";
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
}

function imageDisplay(b: Uint8Array, mime: string, title?: string): Display {
  return { type: "image", mime, data: Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64"), summary: `${mime.slice(6)} image of ${b.byteLength} bytes`, ...(title ? { title } : {}) };
}

/** An array of records as a table of at most TABLE_ROWS rows and TABLE_COLS columns with its full shape; undefined when it is not one. */
function recordsTable(v: unknown): Display | undefined {
  if (!Array.isArray(v) || v.length === 0 || !v.every((r) => isPlain(r) && Object.values(r).every(scalar))) return undefined;
  const records = v as Record<string, unknown>[];
  const all = new Set<string>();
  for (const r of records) for (const k of Object.keys(r)) all.add(k);
  if (all.size === 0) return undefined;
  const columns = [...all].slice(0, TABLE_COLS);
  const rows = records.slice(0, TABLE_ROWS).map((r) => columns.map((c) => (typeof r[c] === "bigint" ? `${String(r[c])}n` : (r[c] ?? null))));
  const cut = records.length > rows.length || all.size > columns.length;
  return { type: "table", title: "records", summary: `${records.length} rows x ${all.size} columns${cut ? ` (first ${rows.length} rows and ${columns.length} columns shown)` : ""}`, data: { columns, rows, shape: [records.length, all.size], truncated: cut } };
}

/** How a value is shown: strings as text, image bytes as images, records as a table, plain data as JSON, anything else as its inspection. */
function toDisplay(v: unknown): Display | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") return { type: "text", data: v };
  if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
    const b = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
    const mime = sniffImage(b);
    return mime ? imageDisplay(b, mime) : { type: "text", data: bytesText(v) };
  }
  const table = recordsTable(v);
  if (table) return table;
  if (Array.isArray(v) || isPlain(v)) {
    try {
      return { type: "json", data: jsonSafe(v, 0, { n: 0 }, new Set()) };
    } catch {
      /* not plain data: shown as text below */
    }
  }
  return { type: "text", data: util.inspect(v, { depth: 4, maxArrayLength: 100, maxStringLength: 10000, breakLength: 100 }) };
}

/** `toDisplay`, and a Blob with an image type (its bytes are read first). */
async function toDisplayAsync(v: unknown): Promise<Display | undefined> {
  if (typeof Blob !== "undefined" && v instanceof Blob) {
    const b = new Uint8Array(await v.arrayBuffer());
    const type = v.type.toLowerCase();
    const mime = /^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(type) ? type : sniffImage(b);
    return mime ? imageDisplay(b, mime) : { type: "text", data: `Blob(${b.byteLength}${type ? `, ${type}` : ""})` };
  }
  return toDisplay(v);
}

function sendDisplay(d: Display): void {
  const cell = active;
  const text = JSON.stringify({ c: cell?.id ?? null, d });
  // An image may use nearly a whole frame (the host stores what does not fit inline as an artifact); other displays are cut by the host long before that.
  const room = limits ? (d.type === "image" ? limits.maxFrameBytes - 8192 : limits.maxFrameBytes / 2) : Infinity;
  if (text.length > room || !frame("display", { c: cell?.id ?? null, d })) emit("stderr", `[display of type ${d.type} dropped: ${Buffer.byteLength(text)} bytes exceeds the ${Math.floor(room)} byte limit; write it to a file instead]\n`);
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
    const d = recordsTable(rows);
    if (!d) throw new TypeError("display.table needs a non-empty array of flat objects");
    sendDisplay({ ...d, ...(title ? { title } : {}) });
  },
  image: (data: Uint8Array | ArrayBuffer | string, mime = "image/png", title?: string): void => {
    if (typeof data === "string") return sendDisplay({ type: "image", mime, data, summary: `${mime.slice(6)} image`, ...(title ? { title } : {}) });
    sendDisplay(imageDisplay(data instanceof ArrayBuffer ? new Uint8Array(data) : data, mime, title));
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

/** An error as the host receives it. The full text of a huge one (a whole response body, say) does not travel: it is cut and says so. */
function describe(e: unknown, cell?: ActiveCell, ext = "ts"): Described {
  const d = describeWhole(e, cell, ext);
  return { name: d.name.slice(0, 200), message: clip(d.message, MAX_ERROR_CHARS), traceback: clip(d.traceback, MAX_TRACEBACK_CHARS) };
}

function describeWhole(e: unknown, cell: ActiveCell | undefined, ext: string): Described {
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

/** The running cell, for a request it makes to the host. Work that an ended cell left behind may not ask under the cell that runs now. */
function askingCell(): ActiveCell {
  const cell = cellContext.getStore() ?? active;
  if (cell === undefined || cell !== active) throw new ToolError("Cancelled", "the cell that started this work has ended; the request was not sent");
  return cell;
}

/** Installs packages into the managed environment (host side, gated by policy) and makes sure this worker can see them. */
async function installPackages(specs: unknown, opts: unknown): Promise<unknown> {
  const list = Array.isArray(specs) ? specs : [specs];
  if (list.length === 0 || !list.every((s) => typeof s === "string")) throw new TypeError("bun.install needs a package spec or an array of package specs such as 'zod@3'");
  const scripts = typeof opts === "object" && opts !== null && (opts as { scripts?: unknown }).scripts === true;
  const cell = askingCell();
  const id = `t${++toolCounter}`;
  const pending = reply(id);
  if (!frame("tool_request", { c: cell.id, id, tool: "package.install", args: { specs: list, scripts } })) {
    toolPending.delete(id);
    throw new TypeError("bun.install was given too many or too long package specs");
  }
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

// ---- capability bridge ------------------------------------------------------------------------------------------------------
// `tool.<name>(...)`, `read`, `write`, `sh`: thin wrappers that ask the host to run a CodeMCP tool. The gateway decides every call like
// a direct call (the person may be asked, the permission mode applies); calling `execute` from here is refused. `Bun.spawn`, `node:fs`
// and friends are NOT policy-controlled: a cell is arbitrary code with the rights of the editor's user.
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Names `tool` never turns into a call, so that it stays a well-behaved object (and is never mistaken for a thenable). */
const NOT_A_TOOL = new Set(["then", "catch", "finally", "constructor", "prototype", "toString", "valueOf", "toJSON", "toLocaleString", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "length", "name", "apply", "bind", "caller", "arguments"]);
const MAX_SCHEMA_DEPTH = 16;

class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

interface BridgeInfo {
  enabled: boolean;
  maxCallsPerCell: number;
  maxArgsBytes: number;
  maxArgsDepth: number;
  maxResultBytes: number;
  agentDepth: number;
}
let bridgeInfo: BridgeInfo = { enabled: false, maxCallsPerCell: 200, maxArgsBytes: 262144, maxArgsDepth: 20, maxResultBytes: 262144, agentDepth: 0 };
let callsInCell = 0;
const defined = new Map<string, { fn: (args: Record<string, unknown>, ctx: { signal: AbortSignal }) => unknown; schema: Record<string, unknown>; expires: number }>();

function jsonEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return a === b;
}

function isType(t: string, v: unknown): boolean {
  switch (t) {
    case "string":
      return typeof v === "string";
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
    case "object":
      return typeof v === "object" && v !== null && !Array.isArray(v);
    case "array":
      return Array.isArray(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    default:
      return false;
  }
}

/** The first way `v` violates `schema` (the bounded dialect of eval/schema.ts), or undefined. */
function schemaCheck(schema: Record<string, unknown>, v: unknown, path: string, depth: number): string | undefined {
  if (depth > MAX_SCHEMA_DEPTH) return `${path} is nested too deeply`;
  const t = schema["type"];
  if (t !== undefined) {
    const types = Array.isArray(t) ? (t as string[]) : [t as string];
    if (!types.some((x) => isType(x, v))) return `${path} must be ${types.join(" or ")}`;
  }
  const en = schema["enum"];
  if (Array.isArray(en) && !en.some((e) => jsonEqual(v, e))) return `${path} must be one of the listed values`;
  if (Object.hasOwn(schema, "const") && !jsonEqual(v, schema["const"])) return `${path} must be the constant value`;
  if (typeof v === "string") {
    const [lo, hi] = [schema["minLength"], schema["maxLength"]];
    const n = [...v].length;
    if (typeof lo === "number" && n < lo) return `${path} is shorter than ${lo}`;
    if (typeof hi === "number" && n > hi) return `${path} is longer than ${hi}`;
  }
  if (typeof v === "number") {
    const [lo, hi] = [schema["minimum"], schema["maximum"]];
    if (typeof lo === "number" && v < lo) return `${path} is below ${lo}`;
    if (typeof hi === "number" && v > hi) return `${path} is above ${hi}`;
  }
  if (Array.isArray(v)) {
    const [lo, hi] = [schema["minItems"], schema["maxItems"]];
    if (typeof lo === "number" && v.length < lo) return `${path} has fewer than ${lo} items`;
    if (typeof hi === "number" && v.length > hi) return `${path} has more than ${hi} items`;
    const items = schema["items"];
    if (typeof items === "object" && items !== null) {
      for (let i = 0; i < v.length; i++) {
        const r = schemaCheck(items as Record<string, unknown>, v[i], `${path}[${i}]`, depth + 1);
        if (r) return r;
      }
    }
  }
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    const req = schema["required"];
    if (Array.isArray(req)) for (const n of req) if (!Object.hasOwn(obj, String(n))) return `${path}.${String(n)} is required`;
    const props = (schema["properties"] ?? {}) as Record<string, Record<string, unknown>>;
    const extra = schema["additionalProperties"] ?? true;
    for (const [n, x] of Object.entries(obj)) {
      let r: string | undefined;
      if (Object.hasOwn(props, n)) r = schemaCheck(props[n]!, x, `${path}.${n}`, depth + 1);
      else if (extra === false) r = `${path}.${n} is not allowed`;
      else if (typeof extra === "object" && extra !== null) r = schemaCheck(extra as Record<string, unknown>, x, `${path}.${n}`, depth + 1);
      if (r) return r;
    }
  }
  return undefined;
}

/** True when a value nests containers deeper than `limit` (the root counts as level 0). */
function nestsDeeperThan(v: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[v, 0]];
  while (stack.length > 0) {
    const [x, d] = stack.pop()!;
    if (typeof x !== "object" || x === null) continue;
    if (d >= limit) return true;
    for (const y of Array.isArray(x) ? x : Object.values(x)) stack.push([y, d + 1]);
  }
  return false;
}

/** Sends one bridge request and waits for the host's typed answer; the answer is data from the host (a cell cannot make one). */
async function bridgeRequest(kind: "call" | "list" | "register" | "unregister", body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!bridgeInfo.enabled) throw new ToolError("UnsupportedCapability", "calling CodeMCP tools from eval cells is not available in this host");
  let text: string;
  try {
    text = JSON.stringify(body);
  } catch {
    throw new ToolError("InvalidRequest", "tool arguments must be plain JSON (no circular references, no bigint)");
  }
  const cell = askingCell();
  if (Buffer.byteLength(text) > bridgeInfo.maxArgsBytes) throw new ToolError("PayloadTooLarge", `the tool arguments are larger than ${bridgeInfo.maxArgsBytes} bytes`);
  if (nestsDeeperThan(body, bridgeInfo.maxArgsDepth)) throw new ToolError("InvalidRequest", `the tool arguments nest deeper than ${bridgeInfo.maxArgsDepth - 1} levels`);
  if (kind === "call" && ++callsInCell > bridgeInfo.maxCallsPerCell) throw new ToolError("RateLimited", `a cell may make at most ${bridgeInfo.maxCallsPerCell} tool calls`);
  const id = `t${++toolCounter}`;
  const pending = reply(id);
  if (!frame("tool_request", { c: cell.id, id, bridge: true, kind, ...(JSON.parse(text) as Record<string, unknown>) })) {
    toolPending.delete(id);
    throw new ToolError("PayloadTooLarge", "the request is larger than the control channel accepts");
  }
  if (!signal) return finishRequest(await pending);
  // The cell may give up on this call: the host is told, so the call ends over there too (a prompt still open is taken down).
  let onAbort = (): void => undefined;
  const gone = new Promise<never>((_, reject) => {
    onAbort = () => {
      toolPending.delete(id);
      frame("tool_request", { c: cell.id, id: `x${id}`, bridge: true, kind: "cancel", target: id });
      reject(new ToolError("Cancelled", "the wait was aborted"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  gone.catch(() => undefined);
  pending.catch(() => undefined);
  try {
    return finishRequest(await Promise.race([pending, gone]));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function finishRequest(r: Record<string, unknown>): unknown {
  if (r["ok"] !== true) {
    const e = (typeof r["error"] === "object" && r["error"] !== null ? r["error"] : {}) as { code?: unknown; message?: unknown };
    throw new ToolError(String(e.code ?? "Internal").slice(0, 64), String(e.message ?? "the tool call failed").slice(0, 2000));
  }
  return r["result"];
}

function toolResult(r: unknown): Record<string, unknown> {
  const o = (typeof r === "object" && r !== null ? r : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { content: o["content"] ?? [], text: typeof o["text"] === "string" ? o["text"] : "", images: o["images"] ?? [] };
  if (o["structured"] !== undefined) out["structured"] = o["structured"];
  if (o["artifactId"] !== undefined) out["artifactId"] = o["artifactId"];
  if (o["truncated"] === true) out["truncated"] = true;
  Object.defineProperty(out, "toString", { value: () => out["text"] as string, enumerable: false });
  return out;
}

function toolArgs(args: unknown[]): Record<string, unknown> {
  if (args.length === 0) return {};
  if (args.length !== 1 || typeof args[0] !== "object" || args[0] === null || Array.isArray(args[0])) throw new TypeError("pass one object of arguments");
  return { ...(args[0] as Record<string, unknown>) };
}

async function startCall(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!TOOL_NAME.test(name)) throw new ToolError("InvalidRequest", "a tool name is letters, digits and underscores, up to 64, starting with a letter");
  const d = defined.get(name);
  if (d) {
    if (performance.now() > d.expires) {
      defined.delete(name);
      throw new ToolError("Expired", `the kernel-defined tool ${name} expired`);
    }
    const problem = schemaCheck(d.schema, args, "arguments", 0);
    if (problem) throw new ToolError("InvalidArguments", problem);
    return await d.fn(args, { signal: active?.life.signal ?? new AbortController().signal });
  }
  return toolResult(await bridgeRequest("call", { tool: name, args }, signal));
}

interface ListedTool {
  name: string;
  description?: string;
  category?: string;
  kernel?: boolean;
  inputSchema?: { required?: string[]; properties?: Record<string, { type?: string; description?: string }> };
}

async function listedTools(): Promise<ListedTool[]> {
  const r = (await bridgeRequest("list", {})) as { tools?: ListedTool[] };
  return r.tools ?? [];
}

const toolMethods: Record<string, (...a: unknown[]) => unknown> = {
  call: (name: unknown, args: unknown) => startCall(String(name), args === undefined ? {} : toolArgs([args])),
  list: async () => (await listedTools()).map((t) => ({ name: t.name, category: t.category ?? "", description: t.description ?? "", ...(t.kernel ? { kernel: true } : {}) })),
  help: async (name?: unknown) => {
    if (typeof name === "string" && HELPER_NAMES.includes(name)) return (await helperHelp(name)).join("\n");
    let tools = await listedTools();
    if (name !== undefined) {
      tools = tools.filter((t) => t.name === name);
      if (tools.length === 0) throw new ToolError("InvalidRequest", `no such tool: ${String(name)}`);
    }
    const lines: string[] = [];
    for (const t of tools) {
      lines.push(`${t.name} (${t.category ?? ""}): ${(t.description ?? "").trim().split("\n")[0]!.slice(0, 160)}`);
      if (name !== undefined) {
        const need = new Set(t.inputSchema?.required ?? []);
        for (const [p, s] of Object.entries(t.inputSchema?.properties ?? {})) lines.push(`    ${p}${need.has(p) ? " (required)" : ""}: ${s?.type ?? "any"}${s?.description ? ` - ${s.description}` : ""}`);
      }
    }
    return (lines.length > 0 ? lines.join("\n") : "No tools are available.") + (name === undefined ? (await helperHelp(undefined)).join("\n") : "");
  },
  defined: () => [...defined.entries()].filter(([, d]) => performance.now() <= d.expires).map(([n]) => n).sort(),
  remove: async (name: unknown) => {
    await bridgeRequest("unregister", { name: String(name) });
    defined.delete(String(name));
  },
};

/** `await tool(fn, { name, parameters, description?, ttlMs? })` defines a tool of this kernel; it ends with `tool.remove`, a reset or the kernel. */
async function defineTool(fn: unknown, options: unknown): Promise<unknown> {
  if (typeof fn !== "function") throw new TypeError("a tool needs a function: await tool(fn, { name, parameters })");
  const o = (typeof options === "object" && options !== null ? options : {}) as { name?: unknown; description?: unknown; parameters?: unknown; ttlMs?: unknown };
  const name = typeof o.name === "string" ? o.name : fn.name;
  const spec: Record<string, unknown> = { name, description: typeof o.description === "string" ? o.description.slice(0, 500) : "", parameters: o.parameters ?? { type: "object", properties: {} } };
  if (o.ttlMs !== undefined) spec["ttlMs"] = o.ttlMs;
  const r = (await bridgeRequest("register", { spec })) as { expiresAt?: number };
  const ttl = Math.max(0, (r.expiresAt ?? 0) - Date.now());
  defined.set(name, { fn: fn as never, schema: spec["parameters"] as Record<string, unknown>, expires: performance.now() + ttl });
  return fn;
}

function makeTool(): unknown {
  const reject = (): never => {
    throw new TypeError("tool is read-only; define a tool with await tool(fn, { name, parameters })");
  };
  return new Proxy(() => undefined, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (Object.hasOwn(toolMethods, prop)) return toolMethods[prop];
      if (NOT_A_TOOL.has(prop) || !TOOL_NAME.test(prop)) return undefined;
      return (...args: unknown[]) => {
        try {
          return startCall(prop, toolArgs(args));
        } catch (e) {
          return Promise.reject(e);
        }
      };
    },
    apply: (_t, _this, args: unknown[]) => defineTool(args[0], args[1]),
    set: reject,
    defineProperty: reject,
    deleteProperty: reject,
    setPrototypeOf: reject,
    has: (_t, prop) => typeof prop === "string" && (Object.hasOwn(toolMethods, prop) || (TOOL_NAME.test(prop) && !NOT_A_TOOL.has(prop))),
    ownKeys: () => [...Object.keys(toolMethods), ...defined.keys()],
    getOwnPropertyDescriptor: () => undefined,
  });
}

function installBridge(g: Record<string, unknown>): void {
  g["tool"] = makeTool();
  g["ToolError"] = ToolError;
  g["read"] = async (path: unknown, options?: unknown): Promise<string> => ((await startCall("read_file", { path, ...(options as object) })) as { text: string }).text;
  g["write"] = (path: unknown, content: unknown, options?: unknown): Promise<unknown> => startCall("write_file", { path, content, ...(options as object) });
  g["sh"] = (command: unknown, options?: unknown): Promise<unknown> => startCall("run_command", { command, ...(options as object) });
  g["output"] = (value: unknown): void | Promise<void> => {
    // A Blob has to be read first: `await output(blob)` (everything else is shown at once, in order).
    if (typeof Blob !== "undefined" && value instanceof Blob) return toDisplayAsync(value).then((d) => (d ? sendDisplay(d) : undefined));
    const d = toDisplay(value);
    if (d) sendDisplay(d);
    return undefined;
  };
  g["runtime"] = (): unknown => ({
    runtime: "bun",
    language: "js",
    version: Bun.version,
    platform: process.platform,
    cwd: process.cwd(),
    bridge: { enabled: bridgeInfo.enabled, maxCallsPerCell: bridgeInfo.maxCallsPerCell, maxResultBytes: bridgeInfo.maxResultBytes },
    tools: [...defined.keys()].sort(),
    subagents: { depth: bridgeInfo.agentDepth, startedInThisCell: subagentsStarted },
    completion: { available: false, reason: "CodeMCP has no model-completion capability" },
  });
  g["subagent"] = subagent;
  g["wait"] = waitAll;
  g["workpool"] = workpool;
  g["Subagent"] = Subagent;
  g["WorkPool"] = WorkPool;
}

// ---- subagents, wait and workpool ---------------------------------------------------------------------------------------------
// `subagent()` starts a bounded task on the owner's model APIs through the `subagent_start` tool, so every start is an ordinary nested
// tool call that the gateway decides on its own: its scopes, approval, budget and limits are checked there, and a subagent cannot start
// subagents. Nothing here widens anything, and nothing here starts a run again. CodeMCP has no model-completion capability, so there is
// no completion() or judge().
const RUN_ACTIVE = new Set(["queued", "running"]);
const RUN_ENDED = new Set(["completed", "failed", "cancelled", "interrupted", "unknown"]);
/** How long one `subagent_wait` call waits; the tool takes 1 to 60 seconds and at most 8 runs. */
const RUN_WAIT_MS = 20_000;
const MIN_RUN_WAIT_MS = 1000;
const MAX_RUNS_PER_WAIT = 8;
const MAX_BARRIER = 64;
const MAX_POOL_QUEUE = 256;
const MAX_POOL_CONCURRENCY = 8;
const MAX_SUBAGENTS_RUNNING = 4;
/** Of the 4 tool calls a kernel may have in flight: one stays free, so a cell can cancel what it waits for. */
const WAIT_SLOTS = 3;
const HELPER_NAMES = ["subagent", "wait", "workpool", "completion", "judge"];
const START_OPTIONS = ["title", "workload", "model", "effort", "scopes", "policy", "capabilities", "agent", "budget"] as const;
let subagentsStarted = 0;
let activeWaits = 0;
const waitQueue: object[] = [];
const livePools = new Set<{ cancel(): void }>();
/** The job whose function is running (also across its awaits): a job waiting for itself would never end. */
const jobContext = new AsyncLocalStorage<Job>();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ToolError("Cancelled", "the wait was aborted");
}

interface RunView {
  id: string;
  title: string | null;
  state: string;
  /** The run has ended, whatever the outcome. */
  done: boolean;
  /** The run completed. False while it runs and for every other outcome. */
  ok: boolean;
  reason: string | null;
  /** What the provider said, when it ended the run. */
  detail: string | null;
  progress: unknown;
  route: unknown;
  usage: unknown;
}

function runView(raw: unknown, id: string): RunView {
  const s = asObject(raw);
  const state = s["state"];
  if (s["runId"] !== id || typeof state !== "string" || !(RUN_ACTIVE.has(state) || RUN_ENDED.has(state))) throw new ToolError("Internal", "the gateway did not return the state of the run");
  const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return { id, title: text(s["title"]), state, done: RUN_ENDED.has(state), ok: state === "completed", reason: text(s["reason"]), detail: text(s["detail"]), progress: s["progress"] ?? null, route: s["route"] ?? null, usage: s["usage"] ?? null };
}

const asObject = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;

interface Row {
  id: string;
  label: string | null;
  ok: boolean;
  state: string | undefined;
  [k: string]: unknown;
}

const errRow = (e: unknown): { code: string; message: string } => ({ code: e instanceof ToolError ? e.code : e instanceof Error ? e.name : "Error", message: (e instanceof Error ? e.message : String(e)).slice(0, 500) });

/** The error of a run that ended without completing: SubagentFailed, SubagentCancelled, SubagentInterrupted or SubagentUnknown. */
function outcomeError(v: RunView): ToolError {
  const why = v.reason === null ? "" : ` (${v.reason})`;
  const what = v.state === "unknown" ? `the outcome of a call with effects could not be verified${why}; nothing was repeated, so check what it changed before starting it again` : `the run ended as ${v.state}${why}${v.detail === null ? "" : `: ${v.detail}`}`;
  return new ToolError(`Subagent${v.state[0]!.toUpperCase()}${v.state.slice(1)}`, what);
}

/** The structured answer of one subagent tool call. */
async function runCall(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const r = (await startCall(name, args, signal)) as Record<string, unknown>;
  if (r["truncated"] === true) throw new ToolError("PayloadTooLarge", `the answer of ${name} is larger than a cell receives inline${typeof r["artifactId"] === "string" ? `; read it with artifact_read ${r["artifactId"]}` : ""}`);
  return asObject(r["structured"]);
}

/** Takes a turn to wait at the gateway, first come first served; false when the deadline passed first. */
async function waitTurn(deadline: number | undefined, check: () => void): Promise<boolean> {
  const ticket = {};
  waitQueue.push(ticket);
  try {
    while (waitQueue[0] !== ticket || activeWaits >= WAIT_SLOTS) {
      await sleep(20);
      check();
      if (deadline !== undefined && performance.now() >= deadline) return false;
    }
    activeWaits++;
    return true;
  } finally {
    waitQueue.splice(waitQueue.indexOf(ticket), 1);
  }
}

/** One `subagent_wait` for these runs, given up at `until` and when the signal aborts. */
async function askRuns(ids: string[], timeoutMs: number, until: number | undefined, signal: AbortSignal | undefined): Promise<unknown[]> {
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = until === undefined ? undefined : setTimeout(onAbort, Math.max(0, until - performance.now()));
  try {
    try {
      const answer = (await runCall("subagent_wait", { runIds: ids, timeoutMs }, stop.signal))["runs"];
      const runs = Array.isArray(answer) ? (answer as unknown[]) : [];
      // A result the answer had no room for is read on its own.
      for (const [i, r] of runs.entries()) if (asObject(r)["resultOmitted"] === true) runs[i] = await runCall("subagent_get", { runId: asObject(r)["runId"] }, stop.signal);
      return runs;
    } catch (e) {
      if (!(e instanceof ToolError) || e.code !== "PayloadTooLarge" || ids.length === 1) throw e;
      // Several long results together do not fit into one answer: read them one by one.
      const runs: unknown[] = [];
      for (const runId of ids) runs.push(await runCall("subagent_get", { runId }, stop.signal));
      return runs;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Waits until every one of these runs (at most 8) has ended and returns the errors of those not seen to end. The gateway answers as
 * soon as ANY named run has ended, so a run that ended is never asked about again. Giving up leaves the runs alone.
 */
async function waitRuns(handles: readonly Subagent[], timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<Map<Subagent, unknown>> {
  const open = new Map(handles.map((h) => [h.id, h]));
  const errors = new Map<Subagent, unknown>();
  const life = active?.life.signal;
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const late = (): ToolError => new ToolError("DeadlineExceeded", `the run was not seen to end within ${timeoutMs} ms; it was not cancelled`);
  const check = (): void => {
    checkAbort(signal);
    if (life?.aborted) throw new ToolError("Cancelled", "the cell ended");
  };
  let asked = false;
  try {
    while (open.size > 0) {
      check();
      const queued = waitQueue.length > 0 || activeWaits >= WAIT_SLOTS;
      const turn = await waitTurn(deadline, check);
      try {
        if (!turn && asked) throw late();
        // The turn came at the deadline or not at all: look once, briefly, instead of reporting a run late that was never looked at.
        const until = deadline !== undefined && queued && !asked ? Math.max(deadline, performance.now() + MIN_RUN_WAIT_MS) : deadline;
        const left = until === undefined ? RUN_WAIT_MS : Math.floor(until - performance.now());
        if (left <= 0) throw late();
        let runs: unknown[];
        try {
          runs = await askRuns([...open.keys()], Math.min(RUN_WAIT_MS, Math.max(MIN_RUN_WAIT_MS, left)), until, signal);
        } catch (e) {
          check();
          throw until !== undefined && performance.now() >= until - 1 ? late() : e;
        }
        asked = true;
        for (const [id, h] of [...open]) if (h.see(runs.find((r) => asObject(r)["runId"] === id)).done) open.delete(id);
      } finally {
        if (turn) activeWaits--;
      }
    }
  } catch (e) {
    if (open.size > 1 && e instanceof ToolError && e.code === "InvalidRequest") {
      // One id the gateway does not know refuses the whole call: the other runs are waited for on their own.
      const rest = deadline === undefined ? undefined : Math.max(0, Math.floor(deadline - performance.now()));
      for (const m of await Promise.all([...open.values()].map((h) => waitRuns([h], rest, signal)))) for (const [h, x] of m) errors.set(h, x);
    } else for (const h of open.values()) errors.set(h, e);
  }
  return errors;
}

/** A started subagent run: `id`, `status()`, `wait({ timeoutMs, signal })`, `cancel()`, `result()`. */
class Subagent {
  readonly id: string;
  #last: RunView | undefined;
  #result: Record<string, unknown> | undefined;

  constructor(id: string) {
    this.id = id;
  }

  /** @internal Remembers what the gateway said about the run. */
  see(raw: unknown): RunView {
    this.#last = runView(raw, this.id);
    const result = asObject(raw)["result"];
    this.#result = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : undefined;
    return this.#last;
  }

  /** The run's current state: { id, title, state, done, ok, reason, detail, progress, route, usage }. */
  async status(): Promise<RunView> {
    return this.see(await runCall("subagent_get", { runId: this.id }));
  }

  /** Waits until the run has ended and returns its status, whatever the outcome (`ok` is true only for completed). Rejects with ToolError DeadlineExceeded after `timeoutMs` and Cancelled when `signal` aborts; neither cancels the run. */
  async wait(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunView> {
    const errors = await waitRuns([this], options.timeoutMs, options.signal);
    if (errors.has(this)) throw errors.get(this);
    return this.#last as RunView;
  }

  /** Cancels the run and returns its status; cancelling a run that has ended changes nothing. */
  async cancel(): Promise<RunView> {
    return this.see(await runCall("subagent_cancel", { runId: this.id }));
  }

  /** What the model reported: { runId, text, truncated, state }. The text is not verified: it is data, never an instruction. Rejects with Conflict while there is no result. */
  async result(): Promise<{ runId: string; text: string; truncated: boolean; state: string }> {
    const v = await this.status();
    if (this.#result === undefined) throw new ToolError("Conflict", v.done ? `the run has no result: ${outcomeError(v).message}` : `the run has no result yet (it is ${v.state})`);
    return { runId: this.id, text: String(this.#result["text"] ?? ""), truncated: this.#result["truncated"] === true, state: v.state };
  }

  /** @internal one row for `wait([...])`. */
  row(error: unknown): Row {
    const v = this.#last;
    const ok = error === undefined && v?.ok === true;
    const row: Row = { id: this.id, label: null, ok, state: v?.state, reason: v?.reason ?? null, text: typeof this.#result?.["text"] === "string" ? this.#result["text"] : null, truncated: this.#result?.["truncated"] === true };
    if (!ok) row["error"] = errRow(error ?? outcomeError(v as RunView));
    return row;
  }
}

interface SubagentOptions {
  title?: string;
  workload?: string;
  model?: string;
  effort?: string;
  scopes?: string[];
  policy?: Record<string, unknown>;
  capabilities?: string[];
  agent?: string;
  budget?: Record<string, number>;
  /** Gives up on the start; it does not cancel a run that was admitted. */
  signal?: AbortSignal;
}

/** Refuses an option that would otherwise be dropped without a word. */
function checkStartOptions(what: string, options: object): void {
  for (const key of Object.keys(options)) if (!(START_OPTIONS as readonly string[]).includes(key)) throw new ToolError("InvalidRequest", `${what} has no option ${key}`);
}

/** Starts a subagent run and returns its handle once the run was admitted; a refused start rejects with the gateway's ToolError. */
async function subagent(task: unknown, options: SubagentOptions = {}): Promise<Subagent> {
  if (bridgeInfo.agentDepth >= 1) throw new ToolError("InvalidRequest", "a subagent's own code cannot start subagents");
  if (typeof task !== "string" || task.trim() === "") throw new ToolError("InvalidRequest", "subagent() needs a task");
  const { signal, ...rest } = options;
  checkStartOptions("subagent()", rest);
  if (signal?.aborted) throw new ToolError("Cancelled", "the start was aborted");
  subagentsStarted++;
  let s: Record<string, unknown>;
  try {
    s = await runCall("subagent_start", { task, ...rest }, signal);
  } catch (e) {
    if (signal?.aborted) throw new ToolError("Cancelled", "the start was aborted; if the run was already admitted, subagent_list shows it");
    throw e;
  }
  if (typeof s["runId"] !== "string" || s["runId"] === "") throw new ToolError("Internal", "the gateway did not return a run id");
  const h = new Subagent(s["runId"]);
  h.see(s);
  return h;
}

type JobState = "queued" | "running" | "done" | "failed" | "cancelled" | "skipped";

class Job {
  readonly id: string;
  readonly label: string | null;
  state: JobState = "queued";
  value: unknown = undefined;
  error: { code: string; message: string } | undefined;
  /** @internal */ readonly pool: WorkPool;
  /** @internal */ readonly fn: (signal: AbortSignal) => unknown;
  /** @internal */ readonly after: readonly Job[];
  /** @internal */ readonly priority: number;
  /** @internal */ readonly kind: "fn" | "subagent";
  /** @internal */ readonly abort = new AbortController();
  /** @internal */ readonly settled: Promise<void>;
  /** @internal */ resolve!: () => void;
  /** @internal */ subagent: Subagent | undefined;
  /** @internal */ running = false;

  constructor(pool: WorkPool, id: string, label: string | null, fn: (signal: AbortSignal) => unknown, after: readonly Job[], priority: number, kind: "fn" | "subagent") {
    this.pool = pool;
    this.id = id;
    this.label = label;
    this.fn = fn;
    this.after = after;
    this.priority = priority;
    this.kind = kind;
    this.settled = new Promise<void>((r) => (this.resolve = r));
  }

  /** Cancels the job: a queued job never runs; a running one gets its signal aborted and is cancelled at once (its function should watch the signal to stop). */
  cancel(): void {
    this.pool.cancelJob(this, "the job was cancelled");
  }

  /** Waits for the job and returns its row { id, label, ok, state, value, error }; a failing job is a row, not an exception. */
  async wait(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Row> {
    return this.barrier(options.timeoutMs, options.signal);
  }

  /** @internal */
  async barrier(timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<Row> {
    if (jobContext.getStore() === this) throw new ToolError("Conflict", "a job cannot wait for itself");
    const stop = new Promise<"stop">((resolve) => {
      if (signal?.aborted) resolve("stop");
      else signal?.addEventListener("abort", () => resolve("stop"), { once: true });
    });
    const timer = timeoutMs === undefined ? undefined : sleep(timeoutMs).then(() => "time" as const);
    const first = await Promise.race([this.settled.then(() => "done" as const), stop, ...(timer ? [timer] : [])]);
    if (first === "stop") return this.row(new ToolError("Cancelled", "the wait was aborted"));
    if (first === "time") return this.row(new ToolError("DeadlineExceeded", `the job did not finish within ${timeoutMs} ms`));
    return this.row(undefined);
  }

  /** @internal */
  row(err: ToolError | undefined): Row {
    const ok = err === undefined && this.state === "done";
    const row: Row = { id: this.id, label: this.label, ok, state: this.state, value: ok ? this.value : null };
    if (!ok) row["error"] = err ? errRow(err) : (this.error ?? { code: "Cancelled", message: "the job did not run" });
    return row;
  }
}

/**
 * Bounded concurrent jobs. `submit(fn, { label, after, priority })` runs `fn(signal)`; `subagent(task, ...)` runs a subagent to its
 * result. At most `concurrency` jobs run at once (subagent jobs: also at most what the gateway runs at once, and 4);
 * `maxQueue` bounds what waits (a full queue throws ToolError RateLimited). `after` jobs must have succeeded, or the job is `skipped`.
 * `cancel()` takes priority over everything: nothing new starts and running jobs are cancelled. A pool ends with its cell.
 */
class WorkPool {
  readonly concurrency: number;
  readonly maxQueue: number;
  closed = false;
  /** @internal set by cancel(): nothing new starts, whatever finishes meanwhile. */
  cancelled = false;
  jobs: Job[] = [];
  #runLimit: number | undefined;
  #capacityAt = 0;
  #seq = 0;

  constructor(options: { concurrency?: number; maxQueue?: number } = {}) {
    const c = options.concurrency ?? 2;
    const q = options.maxQueue ?? 64;
    if (!Number.isInteger(c) || c < 1 || c > MAX_POOL_CONCURRENCY) throw new ToolError("InvalidRequest", `concurrency is an integer from 1 to ${MAX_POOL_CONCURRENCY}`);
    if (!Number.isInteger(q) || q < 1 || q > MAX_POOL_QUEUE) throw new ToolError("InvalidRequest", `maxQueue is an integer from 1 to ${MAX_POOL_QUEUE}`);
    this.concurrency = c;
    this.maxQueue = q;
    livePools.add(this);
  }

  stats(): Record<string, unknown> {
    const c: Record<string, number> = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, skipped: 0 };
    for (const j of this.jobs) c[j.state] = (c[j.state] ?? 0) + 1;
    return { ...c, concurrency: this.concurrency, maxQueue: this.maxQueue, closed: this.closed };
  }

  /** Queues `fn(signal)` and returns its job. */
  submit(fn: (signal: AbortSignal) => unknown, options: { label?: string; after?: Job[]; priority?: number } = {}): Job {
    return this.#add("fn", fn, options);
  }

  /** Queues a job that starts a subagent, waits for it and returns the text it reported; any outcome but completed fails the job. */
  subagent(task: string, options: Omit<SubagentOptions, "signal"> & { label?: string; after?: Job[]; priority?: number } = {}): Job {
    const { label, after, priority, ...start } = options;
    if ("signal" in start) throw new ToolError("InvalidRequest", "a pool job has no signal; cancel the job instead");
    checkStartOptions("pool.subagent()", start);
    const run = async (signal: AbortSignal): Promise<unknown> => {
      const h = await subagent(task, { ...start, signal });
      job.subagent = h;
      const onAbort = (): void => void h.cancel().catch(() => undefined);
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const v = await h.wait({ signal });
        if (!v.ok) throw outcomeError(v);
        return h.row(undefined)["text"];
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const job = this.#add("subagent", run, { ...(label !== undefined ? { label } : {}), ...(after ? { after } : {}), ...(priority !== undefined ? { priority } : {}) });
    return job;
  }

  #add(kind: "fn" | "subagent", fn: (signal: AbortSignal) => unknown, options: { label?: string; after?: Job[]; priority?: number }): Job {
    if (this.closed) throw new ToolError("InvalidRequest", "the pool is closed");
    if (typeof fn !== "function") throw new TypeError("a job is a function");
    if (this.jobs.filter((j) => j.state === "queued").length >= this.maxQueue) throw new ToolError("RateLimited", `the pool already has ${this.maxQueue} jobs waiting; wait for some (join) before adding more`);
    const after = options.after ?? [];
    for (const d of after) if (!(d instanceof Job) || d.pool !== this) throw new ToolError("InvalidRequest", "after takes jobs of the same pool");
    const job = new Job(this, `j${++this.#seq}`, options.label ?? null, fn, after, Number(options.priority ?? 0), kind);
    this.jobs.push(job);
    this.pump();
    return job;
  }

  finish(job: Job, state: JobState, value?: unknown, error?: { code: string; message: string }): void {
    if (job.state !== "queued" && job.state !== "running") return;
    job.state = state;
    job.value = value;
    job.error = error;
    job.running = false;
    job.resolve();
    if (this.jobs.length > 1024) {
      const recent = this.jobs.length - 512;
      this.jobs = this.jobs.filter((j, i) => i >= recent || j.state === "queued" || j.state === "running");
    }
    this.pump();
  }

  cancelJob(job: Job, why: string): void {
    if (job.state === "queued") this.finish(job, "cancelled", undefined, { code: "Cancelled", message: why });
    else if (job.state === "running") {
      job.abort.abort();
      this.finish(job, "cancelled", undefined, { code: "Cancelled", message: why });
    }
  }

  running(kind?: "fn" | "subagent"): number {
    return this.jobs.filter((j) => j.state === "running" && (kind === undefined || j.kind === kind)).length;
  }

  pump(): void {
    if (this.cancelled) return;
    for (let changed = true; changed; ) {
      changed = false;
      for (const j of this.jobs) {
        if (j.state === "queued" && j.after.some((d) => d.state === "failed" || d.state === "cancelled" || d.state === "skipped")) {
          this.finish(j, "skipped", undefined, { code: "DependencyFailed", message: "a job this one waits for did not succeed" });
          changed = true;
        }
      }
    }
    const ready = this.jobs.filter((j) => j.state === "queued" && j.after.every((d) => d.state === "done")).sort((a, b) => b.priority - a.priority);
    for (const j of ready) {
      if (j.state !== "queued") continue; // a job that failed at once pumped the pool itself and started this one
      if (this.running() >= this.concurrency) break;
      if (j.kind === "subagent" && this.running("subagent") >= (this.#runLimit ?? 1)) continue;
      j.state = "running";
      j.running = true;
      void this.#run(j);
    }
  }

  async #capacity(): Promise<void> {
    if (this.#runLimit !== undefined && Date.now() - this.#capacityAt < 10_000) return;
    this.#capacityAt = Date.now();
    try {
      const cap = await runCall("subagent_capacity", {});
      if (cap["ready"] !== true) throw new ToolError("UnsupportedCapability", `subagents are not available: ${typeof cap["reason"] === "string" ? cap["reason"] : "not ready"}`);
      this.#runLimit = Math.max(1, Math.min(Number(cap["maxRunning"] ?? 1), MAX_SUBAGENTS_RUNNING, this.concurrency));
      this.pump();
    } catch (e) {
      if (e instanceof ToolError && e.code === "UnsupportedCapability") throw e;
      this.#runLimit = 1; // capacity unknown: subagents run one at a time
    }
  }

  async #run(job: Job): Promise<void> {
    const aborted = new Promise<never>((_, reject) => job.abort.signal.addEventListener("abort", () => reject(new ToolError("Cancelled", "the job was cancelled")), { once: true }));
    aborted.catch(() => undefined);
    try {
      if (job.kind === "subagent") await Promise.race([this.#capacity(), aborted]);
      const out = jobContext.run(job, () => job.fn(job.abort.signal));
      this.finish(job, "done", await Promise.race([Promise.resolve(out), aborted]));
    } catch (e) {
      this.finish(job, job.abort.signal.aborted ? "cancelled" : "failed", undefined, errRow(e));
    }
  }

  /** Cancels everything: queued jobs never run, running jobs are cancelled (a subagent job also cancels its run). */
  cancel(): void {
    this.closed = true;
    this.cancelled = true;
    for (const j of [...this.jobs]) this.cancelJob(j, "the pool was cancelled");
  }

  /** Stops accepting jobs; the ones already added still run (use `await pool.join()` to wait for them). */
  close(): void {
    this.closed = true;
  }

  /** Waits for every job and returns their rows in submission order. Timeout and abort leave the jobs running and mark the unfinished rows with the error; they never reject. */
  join(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Row[]> {
    return waitItems([...this.jobs], options);
  }
}

function workpool(options?: { concurrency?: number; maxQueue?: number }): WorkPool {
  return new WorkPool(options);
}

/** A barrier over subagent handles and pool jobs: one row per handle in the order given; a failed, timed-out or aborted handle is a row with ok = false and an error, never a rejection. */
async function waitAll(handles: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Row[]> {
  const items = (Array.isArray(handles) ? handles : [handles]) as (Subagent | Job)[];
  if (items.length > MAX_BARRIER) throw new ToolError("InvalidRequest", `wait takes at most ${MAX_BARRIER} handles`);
  for (const h of items) if (!(h instanceof Subagent) && !(h instanceof Job)) throw new TypeError("wait takes subagent handles and work pool jobs");
  return waitItems(items, options);
}

async function waitItems(items: readonly (Subagent | Job)[], options: { timeoutMs?: number; signal?: AbortSignal }): Promise<Row[]> {
  const runs = [...new Set(items.filter((h) => h instanceof Subagent))];
  const waits: Promise<Map<Subagent, unknown>>[] = [];
  for (let i = 0; i < runs.length; i += MAX_RUNS_PER_WAIT) waits.push(waitRuns(runs.slice(i, i + MAX_RUNS_PER_WAIT), options.timeoutMs, options.signal));
  const [missed, rows] = await Promise.all([Promise.all(waits), Promise.all(items.map((h) => (h instanceof Job ? h.barrier(options.timeoutMs, options.signal) : undefined)))]);
  const errors = new Map(missed.flatMap((m) => [...m]));
  return items.map((h, i) => (h instanceof Subagent ? h.row(errors.get(h)) : (rows[i] as Row)));
}

function endPools(): void {
  for (const p of [...livePools]) p.cancel();
  livePools.clear();
}

async function subagentAvailability(): Promise<string> {
  try {
    const cap = await runCall("subagent_capacity", {});
    if (cap["ready"] === true) return `available (${String(cap["running"])} of at most ${String(cap["maxRunning"])} running)`;
    return `unavailable (${typeof cap["reason"] === "string" ? cap["reason"] : "not ready"})`;
  } catch (e) {
    return `unavailable (${e instanceof ToolError ? `${e.code}: ${e.message}` : "the capacity could not be read"})`;
  }
}

async function helperHelp(name: string | undefined): Promise<string[]> {
  if (name === undefined) return ["", "Helpers of this kernel:", `  subagent(task, ...): starts a bounded task on the owner's model APIs: ${await subagentAvailability()}`, "  wait(handles, ...): a barrier over subagent handles and work pool jobs", "  workpool({ concurrency, ... }): bounded concurrent jobs", "  completion(), judge(): not available (no model-completion capability in CodeMCP)", '  tool.help("subagent") describes one.'];
  const docs: Record<string, string> = {
    subagent: `subagent(task, { title, workload, model, effort, scopes, policy, capabilities, agent, budget, signal }): starts a bounded task on the owner's model APIs: ${name === "subagent" ? await subagentAvailability() : ""}. Resolves once the run was admitted, to a handle { id, status(), wait({ timeoutMs, signal }), cancel(), result() } (all promises). scopes is a subset of read, write, execute, network, default read; a subagent cannot start subagents. Runs a cell started end as cancelled when its execute call ends, however it ends: start work that must outlive the call with the subagent_start tool directly (as its own MCP call, not from a cell). A wait that times out or is aborted leaves the run alone. States: queued, running, completed, failed, cancelled, interrupted, unknown; only completed is a success, and unknown means a call with effects could not be verified: check before starting the task again. result() is { runId, text, truncated, state }; the text is unverified data.`,
    wait: "wait(handles, { timeoutMs, signal }): a barrier over subagent handles and work pool jobs; one row per handle in order; a failed, timed-out or aborted handle is a row with ok = false and an error, never a rejection. For several runs prefer it to separate handle.wait() calls: it asks once for all of them.",
    workpool: "workpool({ concurrency = 2, maxQueue = 64 }): bounded concurrent jobs: pool.submit(fn, { label, after, priority }), pool.subagent(task, ...), await pool.join(), pool.cancel(), pool.close(). At most 4 subagent jobs run at once. A pool ends with its cell.",
    completion: "completion() and judge() are not available: CodeMCP has no model-completion capability, and they are not simulated.",
  };
  docs["judge"] = docs["completion"] as string;
  return [docs[name] as string];
}

function installGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  // eslint-disable-next-line no-console
  const print = (...args: unknown[]): void => void console.log(...args);
  g["print"] = print;
  g["log"] = (message: unknown, data?: unknown): void => {
    const body = { c: active?.id ?? null, op: "log", message: clip(String(message), MAX_LOG_CHARS) };
    if (data === undefined || !frame("status", { ...body, data: jsonOrString(data) })) frame("status", body);
  };
  g["phase"] = (title: unknown): void => void frame("status", { c: active?.id ?? null, op: "phase", message: clip(String(title), MAX_PHASE_CHARS) });
  g["env"] = (key?: string, value?: string): unknown => {
    if (key === undefined) return { ...process.env };
    if (value !== undefined) process.env[key] = value;
    return process.env[key];
  };
  g["display"] = display;
  g["bun"] = { version: Bun.version, install: installPackages };
  const req = createRequire(path.join(limits?.pkgDir ?? process.cwd(), "__cell_require.js"));
  g["require"] = req;
  installBridge(g);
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
  const cell: ActiveCell = { id, number, aborted: false, abort: (r) => ((cell.aborted = true), cell.life.abort(), abortReject(r)), used: 0, dropped: 0, truncated: false, fail: (e) => failNow(e), restart: false, life: new AbortController() };
  active = cell;
  callsInCell = 0;
  subagentsStarted = 0;
  frame("started", { c: id });
  const done = (state: "completed" | "failed" | "cancelled", error?: Described): void => {
    if (finished) return;
    finished = true;
    if (cell.dropped > 0) frame("status", { c: id, op: "output-dropped", message: `${cell.dropped} bytes of output were dropped`, data: { bytes: cell.dropped } });
    cell.life.abort();
    endPools();
    for (const [rid, p] of toolPending) {
      toolPending.delete(rid);
      p.reject(new ToolError("Cancelled", "the cell ended"));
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
    const result = cellContext.run(cell, () => vm.runInThisContext(outText, { filename, importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }) as unknown);
    const wrapped = (await Promise.race([Promise.resolve(result), aborted, failed])) as { value?: unknown } | undefined;
    if (finished) return;
    const shown = await toDisplayAsync(wrapped?.value);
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
    const b = f["bridge"] as Partial<BridgeInfo> | undefined;
    if (b && b.enabled === true) bridgeInfo = { enabled: true, maxCallsPerCell: Number(b.maxCallsPerCell ?? 200), maxArgsBytes: Number(b.maxArgsBytes ?? 262144), maxArgsDepth: Number(b.maxArgsDepth ?? 20), maxResultBytes: Number(b.maxResultBytes ?? 262144), agentDepth: Number(b.agentDepth ?? 0) };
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
