import { describe, expect, it } from "vitest";
import { checkUrl, fetchChecked, GITHUB_DOWNLOAD_HOSTS, type HttpResponse, type NetPolicy, type Transport } from "../src/workspace/assets/net.js";

const policy = (transport: Transport, over: Partial<NetPolicy> = {}): NetPolicy => ({ transport, allowedHosts: GITHUB_DOWNLOAD_HOSTS, maxRedirects: 3, headerTimeoutMs: 40, idleTimeoutMs: 40, userAgent: "t", ...over });
const res = (status: number, body: AsyncIterable<Uint8Array> | null = null, h: Record<string, string> = {}): HttpResponse => ({ status, headers: { get: (n) => h[n.toLowerCase()] ?? null }, body });
const never = (signal: AbortSignal): Promise<never> => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true }));
const sig = (): AbortSignal => new AbortController().signal;

describe("bounded HTTPS fetch", () => {
  it("validates scheme, credentials, port and exact host", () => {
    for (const bad of ["http://github.com/x", "https://u:p@github.com/x", "https://github.com:444/x", "https://evilgithub.com/x", "https://github.com.evil.example/x", "https://objects.githubusercontent.com.evil/x", "file:///x", "not a url"]) {
      expect(() => checkUrl(bad, GITHUB_DOWNLOAD_HOSTS, "request"), bad).toThrow();
    }
    expect(checkUrl("https://github.com/oven-sh/bun", GITHUB_DOWNLOAD_HOSTS, "request").hostname).toBe("github.com");
  });

  it("times out when no response headers arrive, and the error is retryable", async () => {
    await expect(fetchChecked("https://github.com/x", policy((r) => never(r.signal)), sig())).rejects.toMatchObject({ code: "timeout", retryable: true });
  });

  it("times out a stalled body but not a slow steady one", async () => {
    const stalled: Transport = async (r) => ({ ...res(200), body: { async *[Symbol.asyncIterator]() { yield new Uint8Array(4); await never(r.signal); } } });
    const f = await fetchChecked("https://github.com/x", policy(stalled), sig());
    await expect((async () => { for await (const c of f.chunks(100)) void c; })()).rejects.toMatchObject({ code: "timeout" });
    const steady: Transport = async () => ({ ...res(200), body: { async *[Symbol.asyncIterator]() { for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 15)); yield new Uint8Array(4); } } } });
    const g = await fetchChecked("https://github.com/x", policy(steady), sig());
    let n = 0;
    for await (const c of g.chunks(100)) n += c.length;
    expect(n).toBe(16);
  });

  it("counts bytes itself: a body past the cap fails whatever the headers say", async () => {
    const t: Transport = async () => res(200, { async *[Symbol.asyncIterator]() { for (let i = 0; i < 100; i++) yield new Uint8Array(100); } }, { "content-length": "10" });
    const f = await fetchChecked("https://github.com/x", policy(t), sig());
    await expect((async () => { for await (const c of f.chunks(5000)) void c; })()).rejects.toMatchObject({ code: "too_large" });
    const huge: Transport = async () => res(200, null, { "content-length": "999999999999" });
    const g = await fetchChecked("https://github.com/x", policy(huge), sig());
    await expect((async () => { for await (const c of g.chunks(5000)) void c; })()).rejects.toMatchObject({ code: "too_large" });
  });

  it("cancels in flight and reports cancelled, not a network error", async () => {
    const ctl = new AbortController();
    const p = fetchChecked("https://github.com/x", policy((r) => never(r.signal), { headerTimeoutMs: 10_000 }), ctl.signal);
    setTimeout(() => ctl.abort(), 10);
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    await expect(fetchChecked("https://github.com/x", policy(async () => res(200)), ctl.signal)).rejects.toMatchObject({ code: "cancelled" });
  });

  it("maps statuses: 404, 5xx retryable, other 4xx not", async () => {
    const at = (s: number) => fetchChecked("https://github.com/x", policy(async () => res(s)), sig());
    await expect(at(404)).rejects.toMatchObject({ code: "release_not_found" });
    await expect(at(502)).rejects.toMatchObject({ code: "http_error", retryable: true });
    await expect(at(401)).rejects.toMatchObject({ code: "http_error", retryable: false });
  });
});
