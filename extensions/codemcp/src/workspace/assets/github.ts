import { timingSafeEqual } from "node:crypto";
import { AssetError } from "./errors.js";
import { fetchJson, GITHUB_API_HOSTS, GITHUB_DOWNLOAD_HOSTS, withRetry, type NetPolicy, type RetryOptions } from "./net.js";
import type { AssetDefinition } from "./types.js";

/** A release reduced to what the installer uses, after validation. This is also what the ETag cache stores. */
export interface ResolvedRelease {
  id: number;
  tag: string;
  version: string;
  assets: ResolvedAsset[];
}

export interface ResolvedAsset {
  name: string;
  size: number;
  /** `sha256:<hex>` exactly as GitHub reported it; undefined when GitHub reported none. */
  digest: string | undefined;
  url: string;
}

// python-build-standalone lists about a thousand assets per release.
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_ASSETS = 4000;
const DIGEST = /^sha256:([0-9a-fA-F]{64})$/;

const bad = (why: string): AssetError => new AssetError("metadata_invalid", `the release metadata is not usable: ${why}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const repoPath = (d: AssetDefinition): string => `${d.source.owner}/${d.source.repo}`;

/** The one URL a release asset may be downloaded from, rebuilt from the definition and the validated tag. */
export function expectedDownloadUrl(d: AssetDefinition, tag: string, name: string): string {
  return `https://github.com/${repoPath(d)}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

/** For a definition that picks by pattern, only the assets it could ever pick are kept (and cached): a release may list hundreds of others. */
function wanted(d: AssetDefinition): (name: string) => boolean {
  const patterns = Object.values(d.targets).flatMap((list) => list.map((v) => v.assetName));
  if (!patterns.every((p): p is RegExp => p instanceof RegExp)) return () => true;
  return (name) => patterns.some((p) => p.test(name));
}

/** Validates GitHub's release JSON against the definition. Everything a later step trusts is checked here. */
export function parseRelease(json: unknown, d: AssetDefinition, expectTag?: string): ResolvedRelease {
  if (!isObj(json)) throw bad("not an object");
  const id = json["id"];
  const tag = json["tag_name"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw bad("no release id");
  if (typeof tag !== "string" || tag.length === 0 || tag.length > 128) throw bad("no release tag");
  if (json["draft"] !== false) throw bad("a draft release");
  if (json["prerelease"] !== false) throw new AssetError("prerelease", "the release is a prerelease");
  if (expectTag !== undefined && tag !== expectTag) throw new AssetError("tag_mismatch", "GitHub returned a different release than the one requested");
  const m = d.source.tagPattern.exec(tag);
  const version = m?.[1];
  if (version === undefined) throw bad("the tag is not a stable release tag");
  const html = json["html_url"];
  if (html !== undefined && html !== `https://github.com/${repoPath(d)}/releases/tag/${encodeURIComponent(tag)}`) throw bad("the release belongs to a different repository");
  const raw = json["assets"];
  if (!Array.isArray(raw) || raw.length > MAX_ASSETS) throw bad("no asset list");
  const assets: ResolvedAsset[] = [];
  const keep = wanted(d);
  for (const a of raw as unknown[]) {
    if (!isObj(a)) throw bad("an asset is not an object");
    const name = a["name"];
    const size = a["size"];
    const url = a["browser_download_url"];
    const digest = a["digest"];
    if (typeof name !== "string" || name.length === 0 || name.length > 255) throw bad("an asset has no name");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) throw bad("an asset has no size");
    if (typeof url !== "string") throw bad("an asset has no download address");
    if (a["state"] !== undefined && a["state"] !== "uploaded") continue; // an unfinished upload is not an asset yet
    if (url !== expectedDownloadUrl(d, tag, name)) throw new AssetError("tag_mismatch", "an asset's download address does not belong to this release");
    if (digest !== undefined && digest !== null && typeof digest !== "string") throw bad("an asset has a malformed digest");
    if (!keep(name)) continue;
    assets.push({ name, size, digest: typeof digest === "string" ? digest : undefined, url });
  }
  return { id, tag, version, assets };
}

/** The single asset called `name`. Several with one name, or none, are refused. */
export function pickAsset(r: ResolvedRelease, name: string): ResolvedAsset {
  const hits = r.assets.filter((a) => a.name === name);
  if (hits.length === 0) throw new AssetError("asset_not_found", "the release has no build for this system");
  if (hits.length > 1) throw new AssetError("ambiguous_asset", "the release lists the same asset more than once");
  return hits[0]!;
}

/**
 * The asset a build names and the version of the program in it: `{version}` in a plain name is the release's version; a pattern picks
 * the highest version the release carries.
 */
export function chooseAsset(r: ResolvedRelease, name: string | RegExp): { asset: ResolvedAsset; version: string } {
  if (typeof name === "string") return { asset: pickAsset(r, name.replaceAll("{version}", r.version)), version: r.version };
  let best: string | undefined;
  let bestName = "";
  for (const a of r.assets) {
    const v = name.exec(a.name)?.[1];
    if (v !== undefined && (best === undefined || compareVersions(v, best) > 0)) [best, bestName] = [v, a.name];
  }
  if (best === undefined) throw new AssetError("asset_not_found", "the release has no build for this system");
  return { asset: pickAsset(r, bestName), version: best };
}

/** `sha256:<64 hex>` → lowercase hex. Anything else (missing included) fails closed. */
export function requireDigest(a: ResolvedAsset): string {
  if (a.digest === undefined) throw new AssetError("digest_missing", "GitHub published no SHA-256 for this asset, so it will not be installed");
  const m = DIGEST.exec(a.digest);
  if (!m) throw new AssetError("digest_malformed", "the asset's SHA-256 is malformed");
  return m[1]!.toLowerCase();
}

export function digestsEqual(expectedHex: string, actualHex: string): boolean {
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(actualHex, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

export type Lookup = { kind: "latest"; etag?: string } | { kind: "tag"; tag: string };

export type LookupResult = { status: "ok"; release: ResolvedRelease; etag: string | undefined } | { status: "notModified" };

/** One GitHub REST call for the release, retried with backoff on transient failures only. */
export async function lookupRelease(d: AssetDefinition, what: Lookup, policy: NetPolicy, retry: RetryOptions, signal: AbortSignal): Promise<LookupResult> {
  if (!GITHUB_API_HOSTS.every((h) => policy.allowedHosts.includes(h))) throw new AssetError("host_not_allowed", "the release API host is not allowed");
  const base = `https://api.github.com/repos/${d.source.owner}/${d.source.repo}/releases`;
  const url = what.kind === "latest" ? `${base}/latest` : `${base}/tags/${encodeURIComponent(what.tag)}`;
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  if (what.kind === "latest" && what.etag !== undefined) headers["if-none-match"] = what.etag;
  const res = await withRetry(() => fetchJson(url, policy, signal, headers, MAX_METADATA_BYTES), retry, signal);
  if (res.status === 304) return { status: "notModified" };
  return { status: "ok", release: parseRelease(res.json, d, what.kind === "tag" ? what.tag : undefined), etag: res.etag };
}

/** Hosts a download of this definition's assets may touch (the API host is deliberately absent). */
export const downloadHosts = (): readonly string[] => GITHUB_DOWNLOAD_HOSTS;

/** Numeric parts of a version (`1.4.5`, `152.0.4-beta.30`): the digit runs in order, words ignored. Versions come from a validated tag pattern. */
const numbers = (v: string): number[] => (v.match(/\d+/g) ?? []).map(Number);

/**
 * Stable comparison of validated versions: the part before `-` first, then the part after it, each number by number with a missing
 * one counting as 0. Taken apart so that `159.0.1-beta.49` is newer than `159.0-beta.50`.
 */
export function compareVersions(a: string, b: string): number {
  const [coreA = "", restA = ""] = a.split("-");
  const [coreB = "", restB = ""] = b.split("-");
  for (const [pa, pb] of [[numbers(coreA), numbers(coreB)], [numbers(restA), numbers(restB)]] as const) {
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] ?? 0) - (pb[i] ?? 0);
      if (d !== 0) return d < 0 ? -1 : 1;
    }
  }
  return 0;
}

/** `>=1.1.0 <2.0.0` style range: every space-separated comparator must hold. */
export function satisfies(version: string, range: string): boolean {
  return range.split(/\s+/).filter(Boolean).every((c) => {
    const m = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(c);
    if (!m) return false;
    const cmp = compareVersions(version, m[2]!);
    switch (m[1] ?? "=") {
      case ">=": return cmp >= 0;
      case "<=": return cmp <= 0;
      case ">": return cmp > 0;
      case "<": return cmp < 0;
      default: return cmp === 0;
    }
  });
}

/** Re-validates a release read back from the cache; a cache file is data, not trust. */
export function reviveRelease(v: unknown, d: AssetDefinition): ResolvedRelease | undefined {
  if (!isObj(v) || typeof v["id"] !== "number" || typeof v["tag"] !== "string" || !Array.isArray(v["assets"])) return undefined;
  const version = d.source.tagPattern.exec(v["tag"])?.[1];
  if (version === undefined || !Number.isSafeInteger(v["id"]) || v["id"] <= 0 || v["assets"].length > MAX_ASSETS) return undefined;
  const assets: ResolvedAsset[] = [];
  for (const a of v["assets"] as unknown[]) {
    if (!isObj(a) || typeof a["name"] !== "string" || typeof a["size"] !== "number" || typeof a["url"] !== "string") return undefined;
    if (a["name"].length === 0 || a["name"].length > 255 || !Number.isSafeInteger(a["size"]) || a["size"] <= 0) return undefined;
    if (a["url"] !== expectedDownloadUrl(d, v["tag"], a["name"])) return undefined;
    assets.push({ name: a["name"], size: a["size"], digest: typeof a["digest"] === "string" ? a["digest"] : undefined, url: a["url"] });
  }
  return { id: v["id"], tag: v["tag"], version, assets };
}
