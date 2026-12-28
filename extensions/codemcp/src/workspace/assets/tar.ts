// A hardened `.tar.gz` extractor with the same guarantees as `zip.ts`: bounded entries, bytes, depth and compression ratio, no path that
// leaves the install directory, no special files and no hard links. A symbolic link is created only when its target resolves, through
// every other link, to something the archive itself put inside the tree; links are made after all files, so nothing is ever written
// through one. The caller extracts into a fresh staging directory that is thrown away on any failure.
import { createReadStream } from "node:fs";
import { chmod, mkdir, open, stat, symlink } from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { AssetError, cancelled, storageError } from "./errors.js";
import { segmentsOf, unsafe, type ExtractOptions, type ExtractResult } from "./zip.js";

export interface TarOptions extends ExtractOptions {
  /** Whether two names differing only in case are different files (Linux). Default: false, so they are refused. */
  caseSensitive?: boolean;
  /** Whether symbolic links may be created at all (not on Windows). Default true. */
  symlinks?: boolean;
}

const BLOCK = 512;
/** Largest pax header or GNU long-name record. */
const MAX_META = 64 * 1024;
const REPORT_EVERY = 4 * 1024 * 1024;
const MAX_LINK_HOPS = 16;

/** Reads exact amounts from the inflated stream and refuses a stream that inflates beyond its budget. */
class Reader {
  private buf: Buffer = Buffer.alloc(0);
  private total = 0;
  private readonly it: AsyncIterator<Buffer>;
  constructor(source: AsyncIterable<Buffer>, private readonly budget: number) {
    this.it = source[Symbol.asyncIterator]();
  }
  /** The next chunk of at most `max` bytes; undefined at the end of the stream. */
  async some(max: number): Promise<Buffer | undefined> {
    while (this.buf.length === 0) {
      const next = await this.it.next();
      if (next.done) return undefined;
      this.total += next.value.length;
      if (this.total > this.budget) throw unsafe("the archive expands beyond the allowed size");
      this.buf = next.value;
    }
    const out = this.buf.subarray(0, max);
    this.buf = this.buf.subarray(out.length);
    return out;
  }
  async exact(n: number): Promise<Buffer> {
    const out = Buffer.allocUnsafe(n);
    let got = 0;
    while (got < n) {
      const c = await this.some(n - got);
      if (!c) throw unsafe("the archive is truncated");
      c.copy(out, got);
      got += c.length;
    }
    return out;
  }
}

const text = (b: Buffer): string => {
  const end = b.indexOf(0);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? b : b.subarray(0, end));
  } catch {
    throw unsafe("an entry name is not valid UTF-8");
  }
};

function octal(b: Buffer): number {
  const s = b.toString("latin1").replace(/\0.*$/s, "").trim();
  if (!/^[0-7]{1,12}$/.test(s)) throw unsafe("a header holds a malformed number");
  return parseInt(s, 8);
}

function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return sum === octal(h.subarray(148, 156));
}

/** `<len> <key>=<value>\n` records of a pax extended header. */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let p = 0;
  while (p < data.length) {
    const sp = data.indexOf(0x20, p);
    const len = sp < 0 ? NaN : Number(data.subarray(p, sp).toString("latin1"));
    if (!Number.isInteger(len) || len <= sp - p + 1 || p + len > data.length || data[p + len - 1] !== 0x0a) throw unsafe("an extended header is malformed");
    const record = data.subarray(sp + 1, p + len - 1);
    const eq = record.indexOf(0x3d);
    if (eq < 0) throw unsafe("an extended header is malformed");
    out.set(record.subarray(0, eq).toString("utf8"), text(record.subarray(eq + 1)));
    p += len;
  }
  return out;
}

interface Link {
  rel: string;
  target: string;
}

/** What the tree holds so far, keyed the way the file system compares names. */
class Tree {
  readonly files = new Set<string>();
  readonly dirs = new Set<string>([""]);
  readonly links = new Map<string, Link>();
  constructor(private readonly fold: boolean) {}
  key(rel: string): string {
    return this.fold ? rel.toLowerCase() : rel;
  }
  /** Records an entry and its parent directories; refuses duplicates and anything nested inside a file or a link. */
  add(rel: string, kind: "file" | "dir" | "link", target = ""): void {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = this.key(parts.slice(0, i).join("/"));
      if (this.files.has(parent) || this.links.has(parent)) throw unsafe("an entry is nested inside a file or a link");
      this.dirs.add(parent);
    }
    const k = this.key(rel);
    if (this.files.has(k) || this.links.has(k) || (kind !== "dir" && this.dirs.has(k))) throw unsafe("the archive has duplicate entries");
    if (kind === "dir") this.dirs.add(k);
    else if (kind === "file") this.files.add(k);
    else this.links.set(k, { rel, target });
  }
  /** Follows a link the way the file system would; it must end on something in the tree without ever stepping above the root. */
  resolve(link: Link): void {
    let hops = 0;
    const walk = (at: string[], target: string): string[] => {
      if (target === "" || target.startsWith("/") || /[\u0000-\u001f\u007f\\:]/.test(target)) throw unsafe("a link points outside the install directory"); // eslint-disable-line no-control-regex
      let cur = at;
      for (const seg of target.split("/")) {
        if (seg === "" || seg === ".") continue;
        if (cur.length > 0 && this.files.has(this.key(cur.join("/")))) throw unsafe("a link points through a file");
        if (seg === "..") {
          if (cur.length === 0) throw unsafe("a link points outside the install directory");
          cur = cur.slice(0, -1);
          continue;
        }
        cur = [...cur, seg];
        const next = this.links.get(this.key(cur.join("/")));
        if (next) {
          if (++hops > MAX_LINK_HOPS) throw unsafe("links form a loop");
          cur = walk(cur.slice(0, -1), next.target);
        } else if (!this.files.has(this.key(cur.join("/"))) && !this.dirs.has(this.key(cur.join("/")))) throw unsafe("a link points at nothing in the archive");
      }
      return cur;
    };
    walk(link.rel.split("/").slice(0, -1), link.target);
  }
}

/** Extracts a gzipped tar into the (fresh, empty) directory `dest`. `onProgress` reports compressed bytes consumed out of the archive's size. */
export async function extractTarGz(archive: string, dest: string, opts: TarOptions): Promise<ExtractResult> {
  const lim = opts.limits;
  const size = (await stat(archive)).size;
  const budget = Math.min(1024 * 1024 + size * lim.maxRatio, lim.maxTotalBytes + lim.maxEntries * 4 * BLOCK + MAX_META);
  const tree = new Tree(opts.caseSensitive !== true);
  const written: string[] = [];
  let totalBytes = 0;
  const input = createReadStream(archive);
  let reported = 0;
  const report = (): void => {
    if (opts.onProgress && (input.bytesRead - reported >= REPORT_EVERY || input.bytesRead === size)) {
      reported = input.bytesRead;
      opts.onProgress(input.bytesRead, size);
    }
  };

  const consume = async (source: AsyncIterable<Buffer>): Promise<void> => {
    const r = new Reader(source, budget);
    await mkdir(dest, { recursive: true, mode: 0o700 });
    let entries = 0;
    let long: { path?: string; linkpath?: string; size?: number } = {};
    for (;;) {
      if (opts.signal?.aborted) throw cancelled();
      const h = await r.exact(BLOCK);
      if (h.every((b) => b === 0)) break;
      if (!checksumOk(h)) throw unsafe("a header fails its checksum");
      const type = String.fromCharCode(h[156] === 0 ? 0x30 : h[156]!);
      const isMeta = type === "x" || type === "g" || type === "L" || type === "K";
      const bytes = isMeta ? octal(h.subarray(124, 136)) : (long.size ?? octal(h.subarray(124, 136)));
      const padding = (BLOCK - (bytes % BLOCK)) % BLOCK;
      if (++entries > lim.maxEntries) throw unsafe("the archive has too many entries");
      if (isMeta) {
        if (bytes > MAX_META) throw unsafe("an extended header is too large");
        const data = await r.exact(bytes);
        await r.exact(padding);
        if (type === "L") long.path = text(data);
        else if (type === "K") long.linkpath = text(data);
        else if (type === "x") {
          const rec = paxRecords(data);
          const p = rec.get("path");
          const l = rec.get("linkpath");
          const s = rec.get("size");
          if (p !== undefined) long.path = p;
          if (l !== undefined) long.linkpath = l;
          if (s !== undefined) {
            if (!/^\d{1,12}$/.test(s)) throw unsafe("an extended header is malformed");
            long.size = Number(s);
          }
        }
        continue;
      }
      // the `prefix` field belongs to the POSIX (`ustar\0`) header only; GNU headers keep times there
      const prefix = h.subarray(257, 263).toString("latin1") === "ustar\0" ? text(h.subarray(345, 500)) : "";
      const name = long.path ?? (prefix === "" ? text(h.subarray(0, 100)) : `${prefix}/${text(h.subarray(0, 100))}`);
      const linkName = long.linkpath ?? text(h.subarray(157, 257));
      long = {};
      if (type !== "0" && type !== "5" && type !== "2") throw unsafe("an entry is a hard link or a special file");
      const parts = segmentsOf(name, lim);
      const flat = opts.root === "";
      if (!flat && parts[0] !== opts.root) throw unsafe("an entry is outside the expected layout");
      const rel = (flat ? parts : parts.slice(1)).join("/");
      if (rel.length > lim.maxPathLength) throw unsafe("an entry path is too long");
      const dir = type === "5" || (type === "0" && name.endsWith("/"));
      if (type === "0" && !dir && rel === "") throw unsafe("an entry is outside the expected layout");
      if (type !== "0" || dir) {
        if (bytes !== 0) throw unsafe("a directory or link carries data");
      }
      const target = rel === "" ? dest : path.join(dest, ...rel.split("/"));
      const back = path.relative(dest, target);
      if (back.startsWith("..") || path.isAbsolute(back)) throw unsafe("an entry escapes the install directory");
      if (dir) {
        if (rel !== "") tree.add(rel, "dir");
        await mkdir(target, { recursive: true, mode: 0o700 });
      } else if (type === "2") {
        if (rel === "" || opts.symlinks === false) throw unsafe("an entry is a link");
        if (linkName.length > lim.maxPathLength) throw unsafe("a link target is too long");
        tree.add(rel, "link", linkName);
      } else {
        if (bytes > lim.maxEntryBytes) throw unsafe("an entry is larger than allowed");
        totalBytes += bytes;
        if (totalBytes > lim.maxTotalBytes) throw unsafe("the archive expands beyond the allowed size");
        tree.add(rel, "file");
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const out = await open(target, "wx", 0o600);
        try {
          let left = bytes;
          while (left > 0) {
            const chunk = await r.some(left);
            if (!chunk) throw unsafe("the archive is truncated");
            await out.writeFile(chunk);
            left -= chunk.length;
            report();
          }
        } finally {
          await out.close();
        }
        await r.exact(padding);
        const mode = opts.keepExecutableBit === true ? octal(h.subarray(100, 108)) : 0;
        await chmod(target, opts.executables.has(rel) || (mode & 0o100) !== 0 ? 0o700 : 0o600);
        written.push(rel);
      }
    }
    if (written.length === 0) throw unsafe("the archive has no files");
    // drain what follows the end marker, so a corrupt or oversized tail is still noticed
    while (await r.some(BLOCK * 64)) continue;
    for (const link of tree.links.values()) tree.resolve(link);
    for (const link of tree.links.values()) {
      const at = path.join(dest, ...link.rel.split("/"));
      await mkdir(path.dirname(at), { recursive: true, mode: 0o700 });
      await symlink(link.target, at);
    }
  };

  try {
    await pipeline(input, createGunzip(), consume, opts.signal ? { signal: opts.signal } : {});
  } catch (e) {
    if (opts.signal?.aborted) throw cancelled();
    if (e instanceof AssetError) throw e;
    if (String((e as NodeJS.ErrnoException).code).startsWith("Z_")) throw unsafe("the archive could not be inflated");
    throw storageError(e) ?? e;
  }
  return { files: written, totalBytes };
}
