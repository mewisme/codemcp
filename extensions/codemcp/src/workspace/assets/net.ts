import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as https from "node:https";
import { open, stat, unlink } from "node:fs/promises";
import { AssetError, cancelled, isAssetError } from "./errors.js";
import { anySignal } from "../abort-any.js";

export interface HttpRequest {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
}

/** One HTTP exchange, redirects NOT followed. Injected so tests never need the network. */
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

/**
 * Node's `https` client, redirects NOT followed. It is used instead of `fetch` because the large release archives (0.3 to 0.7 GB) come
 * through it several times faster (measured 28 MB/s against 6 MB/s for the same 120 MB on the same connection), and because it is the
 * layer the editor's proxy support patches. The caller has already validated the URL (https, allowed host, no credentials).
 */
export function nodeTransport(): Transport {
  return (req) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const r = https.request(new URL(req.url), { method: "GET", headers: req.headers, signal: req.signal }, (res) => {
        // A response nobody reads (a redirect, a refusal) is torn down by the caller's abort; that must not surface as an unhandled stream error.
        res.on("error", () => undefined);
        resolve({
          status: res.statusCode ?? 0,
          headers: { get: (name) => { const v = res.headers[name.toLowerCase()]; return Array.isArray(v) ? v.join(", ") : (v ?? null); } },
          body: res,
        });
      });
      r.on("error", reject);
      r.end();
    });
}

export interface NetPolicy {
  transport: Transport;
  /** Exact host names a request (and every redirect hop) may go to. */
  allowedHosts: readonly string[];
  maxRedirects: number;
  /** Time to response headers. */
  headerTimeoutMs: number;
  /** Longest silence while the body streams. */
  idleTimeoutMs: number;
  userAgent: string;
  now?: () => number;
}

export const GITHUB_API_HOSTS = ["api.github.com"] as const;
/** github.com serves the release URL and redirects to GitHub's release asset CDNs. */
export const GITHUB_DOWNLOAD_HOSTS = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"] as const;

/** HTTPS, no credentials in the URL, default port, host on the allowlist. */
export function checkUrl(raw: string, allowed: readonly string[], hop: "request" | "redirect"): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AssetError("insecure_url", "the download address is not a valid URL");
  }
  if (u.protocol !== "https:") throw new AssetError(hop === "redirect" ? "redirect_refused" : "insecure_url", "only https downloads are allowed");
  if (u.username !== "" || u.password !== "" || (u.port !== "" && u.port !== "443")) throw new AssetError("insecure_url", "the download address carries credentials or a non-standard port");
  if (!allowed.includes(u.hostname)) throw new AssetError(hop === "redirect" ? "redirect_refused" : "host_not_allowed", "the address is not on the list of trusted download hosts");
  return u;
}

export interface Fetched {
  status: number;
  headers: { get(name: string): string | null };
  /** The validated final host (for provenance logs only). */
  host: string;
  /** Streams the body; throws `too_large` the moment more than `maxBytes` arrived, whatever Content-Length said. */
  chunks(maxBytes: number): AsyncGenerator<Uint8Array>;
  dispose(): void;
}

const WITHIN = (v: string | null): number | undefined => {
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

type Hop = { redirect: string } | { fetched: Fetched };

/** One request/response exchange with its own timers and abort controller. */
async function oneHop(target: string, kind: "request" | "redirect", policy: NetPolicy, signal: AbortSignal, headers: Record<string, string>, now: () => number): Promise<Hop> {
  const u = checkUrl(target, policy.allowedHosts, kind);
  const ctl = new AbortController();
  const both = anySignal([signal, ctl.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, why: string): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => ctl.abort(new AssetError("timeout", why, { retryable: true })), ms);
    timer.unref?.();
  };
  const disarm = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const fail = (e: unknown): never => {
    disarm();
    const reason = ctl.signal.reason as unknown;
    ctl.abort();
    if (signal.aborted) throw cancelled();
    if (isAssetError(e)) throw e;
    if (isAssetError(reason)) throw reason;
    throw new AssetError("network", "the network request failed", { retryable: true, cause: e });
  };
  arm(policy.headerTimeoutMs, "the server did not answer in time");
  let res: HttpResponse;
  try {
    res = await policy.transport({ url: u.toString(), headers: { "user-agent": policy.userAgent, ...headers }, signal: both });
  } catch (e) {
    return fail(e);
  }
  disarm();
  if (res.status >= 300 && res.status < 400 && res.status !== 304) {
    ctl.abort();
    const loc = res.headers.get("location");
    if (!loc) throw new AssetError("http_error", `the server redirected without a target (HTTP ${res.status})`);
    try {
      return { redirect: new URL(loc, u).toString() };
    } catch {
      throw new AssetError("redirect_refused", "the redirect target is not a valid URL");
    }
  }
  if (res.status !== 304 && !(res.status >= 200 && res.status < 300)) {
    ctl.abort();
    throw statusError(res.status, res.headers, policy.now ?? now);
  }
  const fetched: Fetched = {
    status: res.status,
    headers: res.headers,
    host: u.hostname,
    dispose: () => {
      disarm();
      ctl.abort();
    },
    async *chunks(maxBytes) {
      const declared = WITHIN(res.headers.get("content-length"));
      if (declared !== undefined && declared > maxBytes) {
        ctl.abort();
        throw new AssetError("too_large", "the download is larger than allowed");
      }
      if (!res.body) return;
      let total = 0;
      const it = res.body[Symbol.asyncIterator]();
      try {
        for (;;) {
          arm(policy.idleTimeoutMs, "the download stalled");
          let next: IteratorResult<Uint8Array>;
          try {
            next = await it.next();
          } catch (e) {
            return fail(e);
          }
          if (next.done) break;
          total += next.value.length;
          if (total > maxBytes) throw new AssetError("too_large", "the download is larger than allowed");
          yield next.value;
        }
      } finally {
        disarm();
        ctl.abort();
        void Promise.resolve(it.return?.()).catch(() => undefined);
      }
    },
  };
  return { fetched };
}

/** GET with manual, validated redirects. 2xx and 304 are returned; every other status is an `AssetError`. */
export async function fetchChecked(url: string, policy: NetPolicy, signal: AbortSignal, headers: Record<string, string> = {}, now: () => number = Date.now): Promise<Fetched> {
  if (signal.aborted) throw cancelled();
  let target = url;
  for (let hop = 0; ; hop++) {
    const r = await oneHop(target, hop === 0 ? "request" : "redirect", policy, signal, headers, now);
    if ("fetched" in r) return r.fetched;
    if (hop >= policy.maxRedirects) throw new AssetError("redirect_refused", "too many redirects");
    target = r.redirect;
  }
}

export function statusError(status: number, headers: { get(name: string): string | null }, now: () => number = Date.now): AssetError {
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = WITHIN(headers.get("x-ratelimit-reset"));
  const retryAfter = WITHIN(headers.get("retry-after"));
  if (status === 429 || (status === 403 && (remaining === "0" || retryAfter !== undefined))) {
    const at = retryAfter !== undefined ? now() + retryAfter * 1000 : reset !== undefined ? reset * 1000 : undefined;
    return new AssetError("rate_limited", "GitHub is rate limiting requests; try again later", at === undefined ? {} : { retryAtMs: at });
  }
  if (status === 404 || status === 410) return new AssetError("release_not_found", "the release or asset was not found");
  if (status >= 500) return new AssetError("http_error", `the server failed (HTTP ${status})`, { retryable: true });
  return new AssetError("http_error", `the request was refused (HTTP ${status})`);
}

export interface RetryOptions {
  attempts: number;
  baseMs: number;
  maxMs: number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
}

export const sleepMs = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(cancelled());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Repeats `fn` after exponential backoff with full jitter, only for failures marked retryable (idempotent GETs). `advanced` says that
 * the failed attempt got further than any before it: the count then starts again, so only attempts in a row without progress add up.
 */
export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions, signal: AbortSignal, advanced: () => boolean = () => false): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (advanced()) attempt = 1;
      if (!isAssetError(e) || !e.retryable || attempt >= o.attempts) throw e;
      const cap = Math.min(o.maxMs, o.baseMs * 2 ** (attempt - 1));
      await o.sleep(Math.floor(o.random() * cap), signal);
    }
  }
}

/** Reads a small JSON body (hard-capped). Returns `notModified` for a 304. */
export async function fetchJson(url: string, policy: NetPolicy, signal: AbortSignal, headers: Record<string, string>, maxBytes: number): Promise<{ status: 200; json: unknown; etag: string | undefined } | { status: 304 }> {
  const res = await fetchChecked(url, policy, signal, headers);
  try {
    if (res.status === 304) return { status: 304 };
    const parts: Buffer[] = [];
    for await (const c of res.chunks(maxBytes)) parts.push(Buffer.from(c));
    let json: unknown;
    try {
      json = JSON.parse(Buffer.concat(parts).toString("utf8"));
    } catch {
      throw new AssetError("metadata_invalid", "the release metadata is not valid JSON");
    }
    return { status: 200, json, etag: res.headers.get("etag") ?? undefined };
  } finally {
    res.dispose();
  }
}

export interface DownloadOptions {
  maxBytes: number;
  expectedSize: number;
  onProgress?: (received: number, total: number | undefined) => void;
  /**
   * Keep what arrived when the transfer is cancelled or fails in a way a retry can fix (a dropped connection, a stall, a short body),
   * and let the next call on the same `dest` continue from there with a `Range` request. The hash always covers the whole file, so a server that
   * ignores or botches the range is harmless: it is answered by starting over.
   */
  resume?: boolean;
}

/** Feeds the first `length` bytes already on disk into `hash`, so a continued download still hashes the whole file. */
async function hashPrefix(hash: Hash, file: string, length: number, signal: AbortSignal): Promise<void> {
  for await (const chunk of createReadStream(file, { start: 0, end: length - 1 })) {
    if (signal.aborted) throw cancelled();
    hash.update(chunk as Buffer);
  }
}

/** `bytes <start>-<end>/<total>` exactly as asked for, or undefined. */
function parseContentRange(v: string | null): { start: number; end: number; total: number } | undefined {
  const m = v === null ? undefined : /^bytes (\d+)-(\d+)\/(\d+)$/.exec(v.trim());
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : undefined;
}

/**
 * Streams a body into `dest` (mode 0600), hashing it as it arrives. The partial file is removed on any failure, except that with
 * `resume` a retryable failure or a cancellation leaves it for the next attempt. `expectedSize` is the GitHub-reported size: more or fewer bytes
 * than that is an error, so the hash is of exactly the asset that was resolved.
 */
export async function downloadToFile(url: string, dest: string, policy: NetPolicy, signal: AbortSignal, opts: DownloadOptions): Promise<{ sha256: string; bytes: number }> {
  let have = opts.resume === true ? ((await stat(dest).catch(() => undefined))?.size ?? 0) : 0;
  if (have === opts.expectedSize && have > 0) {
    // everything had arrived when the last run ended
    const hash = createHash("sha256");
    await hashPrefix(hash, dest, have, signal);
    return { sha256: hash.digest("hex"), bytes: have };
  }
  if (have > opts.expectedSize) {
    await unlink(dest).catch(() => undefined);
    have = 0;
  }
  const res = await fetchChecked(url, policy, signal, have > 0 ? { accept: "application/octet-stream", range: `bytes=${have}-` } : { accept: "application/octet-stream" });
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const hash = createHash("sha256");
    let resumed = false;
    if (have > 0 && res.status === 206) {
      const r = parseContentRange(res.headers.get("content-range"));
      if (r?.start !== have || r.end !== opts.expectedSize - 1 || r.total !== opts.expectedSize) throw new AssetError("http_error", "the server answered a resumed download with a different range");
      await hashPrefix(hash, dest, have, signal);
      resumed = true;
    } else if (res.status !== 200) {
      throw new AssetError("http_error", `the download did not return the file (HTTP ${res.status})`);
    }
    // a server that ignored the range sends the whole file again: start over
    const base = resumed ? have : 0;
    fh = await open(dest, resumed ? "a" : have > 0 ? "w" : "wx", 0o600);
    let bytes = base;
    const total = resumed ? opts.expectedSize : (WITHIN(res.headers.get("content-length")) ?? opts.expectedSize);
    for await (const c of res.chunks(Math.min(opts.maxBytes, opts.expectedSize) - base)) {
      hash.update(c);
      let off = 0;
      while (off < c.length) off += (await fh.write(c, off)).bytesWritten;
      bytes += c.length;
      opts.onProgress?.(bytes, total);
    }
    if (bytes !== opts.expectedSize) throw new AssetError("size_mismatch", "the downloaded size differs from the size GitHub reported", { retryable: bytes < opts.expectedSize });
    await fh.sync();
    const done = fh;
    fh = undefined;
    await done.close();
    return { sha256: hash.digest("hex"), bytes };
  } catch (e) {
    const keep = opts.resume === true && isAssetError(e) && (e.retryable || e.code === "cancelled");
    await fh?.close().catch(() => undefined);
    if (!keep) await unlink(dest).catch(() => undefined);
    throw e;
  } finally {
    res.dispose();
  }
}
