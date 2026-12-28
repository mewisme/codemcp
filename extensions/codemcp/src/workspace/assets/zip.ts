import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import * as path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { AssetError, cancelled, storageError } from "./errors.js";

export interface ExtractLimits {
  maxEntries: number;
  /** Declared and actual bytes of one file. */
  maxEntryBytes: number;
  /** Declared and actual bytes of all files together. */
  maxTotalBytes: number;
  /** Longest path (relative to the install root), in characters. */
  maxPathLength: number;
  maxDepth: number;
  /** A file may inflate to at most this many times its compressed size (plus 1 MiB). */
  maxRatio: number;
}

export interface ExtractOptions {
  limits: ExtractLimits;
  /** Every entry must live under this top-level directory; it is stripped. */
  root: string;
  /** Relative paths (root stripped) that get the executable bit. Everything else is 0600. */
  executables: ReadonlySet<string>;
  /** Also give the owner-execute bit to every file a Unix archive marks executable (never group/world bits, never setuid). */
  keepExecutableBit?: boolean;
  signal?: AbortSignal | undefined;
  /** Called with the bytes written so far and the declared total of all files, at most every few MiB. */
  onProgress?: ((written: number, total: number) => void) | undefined;
}

export interface ExtractResult {
  files: string[];
  totalBytes: number;
}

/** What validating an archive found, without writing anything. */
export interface ZipInspection {
  entries: number;
  files: number;
  /** Sum of the declared sizes of all files. */
  declaredBytes: number;
}

export const unsafe = (why: string): AssetError => new AssetError("unsafe_archive", `the archive was refused: ${why}`);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(prev: number, buf: Uint8Array): number {
  let c = ~prev >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

interface Entry {
  name: string;
  /** Path relative to the stripped root ("" for the root directory itself). */
  rel: string;
  dir: boolean;
  method: number;
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  nameBytes: Buffer;
  /** Unix permission bits from a Unix archive; 0 otherwise. */
  mode: number;
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Validates one entry name; returns its segments. Names are compared as given, never normalised into safety. */
export function segmentsOf(name: string, lim: ExtractLimits): string[] {
  if (name.length === 0) throw unsafe("an entry has no name");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f:\\*?"<>|]/.test(name)) throw unsafe("an entry name has a forbidden character");
  if (name.startsWith("/")) throw unsafe("an entry has an absolute path");
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  const parts = trimmed.split("/");
  for (const p of parts) {
    if (p === "" || p === "." || p === "..") throw unsafe("an entry path escapes or is not normalised");
    if (p.length > 255 || p.endsWith(".") || p.endsWith(" ") || RESERVED.test(p)) throw unsafe("an entry name is not portable");
  }
  if (parts.length > lim.maxDepth + 1) throw unsafe("an entry path is nested too deeply");
  return parts;
}

async function readCentralDirectory(fh: Awaited<ReturnType<typeof open>>, size: number, opts: ExtractOptions): Promise<{ entries: Entry[]; cdOffset: number; declared: number }> {
  const lim = opts.limits;
  if (size < 22) throw unsafe("not a zip file");
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = Buffer.alloc(tailLen);
  await fh.read(tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw unsafe("no end-of-archive record");
  const disk = tail.readUInt16LE(eocd + 4);
  const cdDisk = tail.readUInt16LE(eocd + 6);
  const onDisk = tail.readUInt16LE(eocd + 8);
  const total = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw unsafe("multi-disk archives are not supported");
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw unsafe("zip64 archives are not supported");
  if (total === 0 || total > lim.maxEntries) throw unsafe("the archive has too many or no entries");
  const eocdPos = size - tailLen + eocd;
  if (cdOffset + cdSize > eocdPos || cdSize > 1024 * 1024) throw unsafe("the central directory is inconsistent");
  const cd = Buffer.alloc(cdSize);
  let got = 0;
  while (got < cdSize) {
    const { bytesRead } = await fh.read(cd, got, cdSize - got, cdOffset + got);
    if (bytesRead === 0) throw unsafe("the central directory is truncated");
    got += bytesRead;
  }
  const entries: Entry[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  let declared = 0;
  let p = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw unsafe("a central directory record is malformed");
    const madeBy = cd.readUInt16LE(p + 4);
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const crc = cd.readUInt32LE(p + 16);
    const csize = cd.readUInt32LE(p + 20);
    const usize = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const diskNo = cd.readUInt16LE(p + 34);
    const attrs = cd.readUInt32LE(p + 38);
    const offset = cd.readUInt32LE(p + 42);
    const end = p + 46 + nameLen + extraLen + commentLen;
    if (end > cd.length) throw unsafe("a central directory record is truncated");
    const nameBytes = Buffer.from(cd.subarray(p + 46, p + 46 + nameLen));
    p = end;
    if (diskNo !== 0) throw unsafe("multi-disk archives are not supported");
    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0) throw unsafe("encrypted entries are not supported");
    if (method !== 0 && method !== 8) throw unsafe("an entry uses an unsupported compression method");
    if (csize === 0xffffffff || usize === 0xffffffff || offset === 0xffffffff) throw unsafe("zip64 entries are not supported");
    if (method === 0 && csize !== usize) throw unsafe("a stored entry has inconsistent sizes");
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    } catch {
      throw unsafe("an entry name is not valid UTF-8");
    }
    const parts = segmentsOf(name, lim);
    const slash = name.endsWith("/");
    const host = madeBy >>> 8;
    let dir = slash;
    let mode = 0;
    if (host === 3) {
      mode = (attrs >>> 16) & 0o777;
      const type = (attrs >>> 16) & 0o170000;
      if (type === 0o040000) dir = true;
      else if (type === 0o100000 || type === 0) dir = slash;
      else throw unsafe("an entry is a link or a special file");
      if (dir !== slash) throw unsafe("an entry's type contradicts its name");
    } else {
      // DOS/NTFS style attributes: bit 0x400 marks a reparse point (symbolic link or junction)
      if ((attrs & 0x400) !== 0 || (attrs & 0x40) !== 0) throw unsafe("an entry is a link or a special file");
      if ((attrs & 0x10) !== 0 && !slash) throw unsafe("an entry's type contradicts its name");
    }
    const flat = opts.root === "";
    if (!flat && parts[0] !== opts.root) throw unsafe("an entry is outside the expected layout");
    const relParts = flat ? parts : parts.slice(1);
    const rel = relParts.join("/");
    if (rel.length > lim.maxPathLength) throw unsafe("an entry path is too long");
    const key = rel.toLowerCase();
    if (seen.has(key)) throw unsafe("the archive has duplicate entries");
    seen.add(key);
    if (relParts.length === 0 && !dir) throw unsafe("an entry is outside the expected layout");
    if (!dir) {
      if (usize > lim.maxEntryBytes) throw unsafe("an entry is larger than allowed");
      if (usize > 1024 * 1024 + csize * lim.maxRatio) throw unsafe("an entry's compression ratio is implausible");
      declared += usize;
      if (declared > lim.maxTotalBytes) throw unsafe("the archive expands beyond the allowed size");
      files.add(key);
    }
    entries.push({ name, rel, dir, method, crc, csize, usize, offset, nameBytes, mode });
  }
  // a file may not also be a directory prefix of another entry
  for (const e of entries) {
    const parts = e.rel.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) if (files.has(parts.slice(0, i).join("/"))) throw unsafe("an entry is nested inside a file");
  }
  return { entries, cdOffset, declared };
}

/** Validates the whole central directory against the same rules extraction uses and writes nothing. */
export async function inspectZip(archive: string, opts: ExtractOptions): Promise<ZipInspection> {
  const fh = await open(archive, "r");
  try {
    const { entries, declared } = await readCentralDirectory(fh, (await fh.stat()).size, opts);
    return { entries: entries.length, files: entries.filter((e) => !e.dir).length, declaredBytes: declared };
  } finally {
    await fh.close();
  }
}

const REPORT_EVERY = 4 * 1024 * 1024;

/** Extracts a zip into the (fresh, empty) directory `dest`. Fully validates the central directory before writing anything. */
export async function extractZip(archive: string, dest: string, opts: ExtractOptions): Promise<ExtractResult> {
  const lim = opts.limits;
  const fh = await open(archive, "r");
  try {
    const size = (await fh.stat()).size;
    const { entries, cdOffset, declared } = await readCentralDirectory(fh, size, opts);
    let reported = 0;
    const report = (written: number): void => {
      if (opts.onProgress && (written - reported >= REPORT_EVERY || written === declared)) {
        reported = written;
        opts.onProgress(written, declared);
      }
    };
    await mkdir(dest, { recursive: true, mode: 0o700 });
    const written: string[] = [];
    let totalBytes = 0;
    for (const e of entries) {
      if (opts.signal?.aborted) throw cancelled();
      const target = e.rel === "" ? dest : path.join(dest, ...e.rel.split("/"));
      // belt and braces: the validated segments cannot leave dest, but verify the joined path anyway
      const back = path.relative(dest, target);
      if (back.startsWith("..") || path.isAbsolute(back)) throw unsafe("an entry escapes the install directory");
      if (e.dir) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        continue;
      }
      const local = Buffer.alloc(30);
      await fh.read(local, 0, 30, e.offset);
      if (local.readUInt32LE(0) !== 0x04034b50) throw unsafe("a local header is malformed");
      const lnLen = local.readUInt16LE(26);
      const leLen = local.readUInt16LE(28);
      const ln = Buffer.alloc(lnLen);
      await fh.read(ln, 0, lnLen, e.offset + 30);
      if (!ln.equals(e.nameBytes)) throw unsafe("a local header does not match the central directory");
      const dataStart = e.offset + 30 + lnLen + leLen;
      if (dataStart + e.csize > cdOffset) throw unsafe("an entry's data overlaps the central directory");
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      let count = 0;
      let crc = 0;
      const budget = (): number => Math.min(lim.maxEntryBytes, e.usize, lim.maxTotalBytes - totalBytes);
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          count += chunk.length;
          if (count > budget() || count > 1024 * 1024 + e.csize * lim.maxRatio) return cb(unsafe("an entry expands beyond its declared size"));
          crc = crc32(crc, chunk);
          report(totalBytes + count);
          cb(null, chunk);
        },
      });
      try {
        const out = createWriteStream(target, { flags: "wx", mode: 0o600 });
        if (e.csize === 0) {
          out.end();
          await new Promise<void>((resolve, reject) => out.once("close", resolve).once("error", reject));
        } else {
          const src = createReadStream(archive, { start: dataStart, end: dataStart + e.csize - 1 });
          if (e.method === 8) await pipeline(src, createInflateRaw(), counter, out, opts.signal ? { signal: opts.signal } : {});
          else await pipeline(src, counter, out, opts.signal ? { signal: opts.signal } : {});
        }
        if (count !== e.usize) throw unsafe("an entry's size differs from its header");
        if (crc !== e.crc) throw unsafe("an entry fails its checksum");
      } catch (err) {
        await rm(target, { force: true }).catch(() => undefined);
        if (opts.signal?.aborted) throw cancelled();
        if (err instanceof AssetError) throw err;
        throw storageError(err) ?? unsafe("an entry could not be inflated");
      }
      totalBytes += count;
      await chmod(target, opts.executables.has(e.rel) || (opts.keepExecutableBit === true && (e.mode & 0o100) !== 0) ? 0o700 : 0o600);
      written.push(e.rel);
    }
    return { files: written, totalBytes };
  } finally {
    await fh.close();
  }
}
