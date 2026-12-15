import { createHash } from "node:crypto";
import { crc32 as nodeCrc32, deflateRawSync } from "node:zlib";
import type { HttpRequest, HttpResponse, Transport } from "../../src/workspace/assets/net.js";

export interface ZipEntry {
  name: string;
  data?: Buffer;
  type?: "file" | "dir" | "symlink" | "fifo";
  /** Unix permission bits (default 0o644 / 0o755 for dirs). */
  mode?: number;
  method?: 0 | 8;
  /** Written into the central directory instead of the real uncompressed size (a lying header). */
  lieUsize?: number;
  /** madeBy host: 3 = Unix (default), 0 = DOS. */
  host?: 0 | 3;
  dosAttrs?: number;
}

/** A minimal zip writer that can also produce hostile archives (names, link types, lying sizes). */
export function buildZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const type = e.type ?? (e.name.endsWith("/") ? "dir" : "file");
    const raw = type === "file" || type === "symlink" ? (e.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
    const method = e.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(e.name, "utf8");
    const crc = nodeCrc32(raw);
    const usize = e.lieUsize ?? raw.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(usize, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, body);
    const host = e.host ?? 3;
    const typeBits = type === "dir" ? 0o040000 : type === "symlink" ? 0o120000 : type === "fifo" ? 0o010000 : 0o100000;
    const mode = (e.mode ?? (type === "dir" ? 0o755 : 0o644)) | typeBits;
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((host << 8) | 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(usize, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(host === 3 ? (mode << 16) >>> 0 : (e.dosAttrs ?? (type === "dir" ? 0x10 : 0)), 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** The program every fixture archive carries: the fixture smoke test accepts exactly this marker. */
export const GOOD_BINARY = Buffer.from("CODEMCP-FIXTURE-OK\n".repeat(50));

export interface FixtureAsset {
  name: string;
  archive: Buffer;
  /** Override what the release JSON says. */
  digest?: string | null;
  size?: number;
  url?: string;
  extra?: Record<string, unknown>;
}

export interface FixtureRelease {
  id: number;
  tag: string;
  /** `owner/repo` the release belongs to (default the Bun repository). */
  repo?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: FixtureAsset[];
  html?: string;
}

/** Archive in the shape of the official Bun zips: one top-level directory holding the executable. */
export function bunArchive(root: string, exe = "bun", binary: Buffer = GOOD_BINARY, extra: ZipEntry[] = []): Buffer {
  return buildZip([{ name: `${root}/`, type: "dir" }, { name: `${root}/${exe}`, data: binary, mode: 0o755 }, ...extra]);
}

export function makeRelease(version: string, id: number, roots = ["bun-linux-x64", "bun-linux-x64-baseline"], binary: Buffer = GOOD_BINARY): FixtureRelease {
  const tag = `bun-v${version}`;
  return { id, tag, assets: roots.map((r) => ({ name: `${r}.zip`, archive: bunArchive(r, "bun", binary) })) };
}

export function releaseJson(r: FixtureRelease): Record<string, unknown> {
  return {
    id: r.id,
    tag_name: r.tag,
    draft: r.draft ?? false,
    prerelease: r.prerelease ?? false,
    html_url: r.html ?? `https://github.com/${r.repo ?? "oven-sh/bun"}/releases/tag/${r.tag}`,
    assets: r.assets.map((a) => ({
      name: a.name,
      size: a.size ?? a.archive.length,
      state: "uploaded",
      content_type: "application/zip",
      ...(a.digest === null ? {} : { digest: a.digest ?? `sha256:${sha256(a.archive)}` }),
      browser_download_url: a.url ?? `https://github.com/${r.repo ?? "oven-sh/bun"}/releases/download/${r.tag}/${a.name}`,
      ...a.extra,
    })),
  };
}

export interface Hit {
  url: string;
  headers: Record<string, string>;
}

export interface NetBehavior {
  /** Called for each request before the routes; return a response to short-circuit. */
  intercept?: (req: HttpRequest) => HttpResponse | Promise<HttpResponse> | undefined;
  /** Body chunking and failure injection for downloads. */
  chunkSize?: number;
  failAfterBytes?: number;
  /** Per-chunk gate (e.g. to pause a download until the test says so). */
  beforeChunk?: (index: number, signal: AbortSignal) => Promise<void>;
  /** Make the CDN send this many extra bytes beyond the declared size. */
  extraBytes?: number;
  contentLength?: boolean;
  /** Fail only the first `failTimes` downloads (default: every one) when `failAfterBytes` is set. */
  failTimes?: number;
  /** Answer `Range: bytes=N-` with 206 and the rest of the file (default: ignore the header and send everything). */
  supportRange?: boolean;
}

/** `raw` lets the HTTP bridge used by the multi-process test copy the headers onto a real socket. */
const headersOf = (h: Record<string, string>): HttpResponse["headers"] => Object.assign({ get: (n: string) => h[n.toLowerCase()] ?? null }, { raw: h });

export function bodyOf(buf: Buffer, b: NetBehavior, signal: AbortSignal): AsyncIterable<Uint8Array> {
  const size = b.chunkSize ?? 16 * 1024;
  return {
    async *[Symbol.asyncIterator]() {
      let sent = 0;
      let i = 0;
      const all = b.extraBytes ? Buffer.concat([buf, Buffer.alloc(b.extraBytes, 7)]) : buf;
      while (sent < all.length) {
        if (signal.aborted) throw new Error("aborted");
        await b.beforeChunk?.(i++, signal);
        if (signal.aborted) throw new Error("aborted");
        if (b.failAfterBytes !== undefined && sent >= b.failAfterBytes) throw new Error("connection reset");
        const end = Math.min(all.length, sent + size, b.failAfterBytes !== undefined ? Math.max(sent + 1, b.failAfterBytes) : Infinity);
        yield all.subarray(sent, end);
        sent = end;
      }
    },
  };
}

/** A deterministic stand-in for api.github.com + github.com + the release CDN. */
export class FakeGithub {
  releases = new Map<string, FixtureRelease>();
  latestTag: string | undefined;
  hits: Hit[] = [];
  etag = 'W/"etag-1"';
  behavior: NetBehavior = {};
  cdnHost = "release-assets.githubusercontent.com";
  apiStatus: number | undefined;
  apiHeaders: Record<string, string> = {};
  /** Downloads that were cut short so far, and the start offset of every ranged request. */
  failed = 0;
  ranges: number[] = [];

  add(r: FixtureRelease, latest = true): this {
    this.releases.set(r.tag, r);
    if (latest) {
      this.latestTag = r.tag;
      this.etag = `W/"etag-${r.tag}"`;
    }
    return this;
  }

  count(match: string | RegExp): number {
    return this.hits.filter((h) => (typeof match === "string" ? h.url.includes(match) : match.test(h.url))).length;
  }

  transport: Transport = async (req) => {
    this.hits.push({ url: req.url, headers: req.headers });
    const early = await this.behavior.intercept?.(req);
    if (early) return early;
    const u = new URL(req.url);
    if (u.hostname === "api.github.com") return this.api(u, req);
    if (u.hostname === "github.com") return this.download(u);
    if (u.hostname === this.cdnHost) return this.cdn(u, req);
    return { status: 404, headers: headersOf({}), body: null };
  };

  private api(u: URL, req: HttpRequest): HttpResponse {
    if (this.apiStatus !== undefined) return { status: this.apiStatus, headers: headersOf(this.apiHeaders), body: null };
    const m = /^\/repos\/([^/]+\/[^/]+)\/releases\/(latest|tags\/(.+))$/.exec(u.pathname);
    if (!m) return { status: 404, headers: headersOf({}), body: null };
    const tag = m[2] === "latest" ? this.latestTag : decodeURIComponent(m[3]!);
    const r = tag === undefined ? undefined : this.releases.get(tag);
    if (!r || (r.repo ?? "oven-sh/bun") !== m[1]) return { status: 404, headers: headersOf({}), body: null };
    if (req.headers["if-none-match"] === this.etag) return { status: 304, headers: headersOf({ etag: this.etag }), body: null };
    const body = Buffer.from(JSON.stringify(releaseJson(r)));
    return { status: 200, headers: headersOf({ etag: this.etag, "content-type": "application/json" }), body: bodyOf(body, {}, req.signal) };
  }

  private download(u: URL): HttpResponse {
    const m = /^\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    const rel = m ? this.releases.get(decodeURIComponent(m[2]!)) : undefined;
    if (!m || !rel || (rel.repo ?? "oven-sh/bun") !== m[1]) return { status: 404, headers: headersOf({}), body: null };
    return { status: 302, headers: headersOf({ location: `https://${this.cdnHost}/blob/${m[2]}/${m[3]}?sig=abc` }), body: null };
  }

  private cdn(u: URL, req: HttpRequest): HttpResponse {
    const m = /^\/blob\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    const r = m ? this.releases.get(decodeURIComponent(m[1]!)) : undefined;
    const a = r?.assets.find((x) => x.name === decodeURIComponent(m![2]!));
    if (!a) return { status: 404, headers: headersOf({}), body: null };
    const b = { ...this.behavior };
    if (b.failAfterBytes !== undefined) {
      if (b.failTimes !== undefined && this.failed >= b.failTimes) delete b.failAfterBytes;
      else this.failed++;
    }
    const range = b.supportRange === true ? /^bytes=(\d+)-$/.exec(req.headers["range"] ?? "") : null;
    if (range) {
      const from = Number(range[1]);
      this.ranges.push(from);
      const rest = a.archive.subarray(from);
      return { status: 206, headers: headersOf({ "content-length": String(rest.length), "content-range": `bytes ${from}-${a.archive.length - 1}/${a.archive.length}` }), body: bodyOf(rest, b, req.signal) };
    }
    const h: Record<string, string> = b.contentLength === false ? {} : { "content-length": String(a.archive.length) };
    return { status: 200, headers: headersOf(h), body: bodyOf(a.archive, b, req.signal) };
  }
}
