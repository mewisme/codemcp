// ASM-12: the grammar installer keeps its pinned URL, size cap, SHA-256 install step and host policy after sharing the downloader.
import { describe, expect, it } from "vitest";
import type { ToolCtx } from "../src/workspace/catalog.js";
import { astGrammarInstall, nodeGrammarFetch } from "../src/workspace/grammars.js";
import type { HttpResponse, Transport } from "../src/workspace/assets/net.js";

const sig = (): AbortSignal => new AbortController().signal;
const body = (...parts: Uint8Array[]): AsyncIterable<Uint8Array> => ({ async *[Symbol.asyncIterator]() { for (const p of parts) yield p; } });
const res = (status: number, b: AsyncIterable<Uint8Array> | null = null, h: Record<string, string> = {}): HttpResponse => ({ status, headers: { get: (n) => h[n.toLowerCase()] ?? null }, body: b });
const redirect = (to: string): HttpResponse => res(302, null, { location: to });

describe("grammar download through the shared fetcher", () => {
  it("follows github.com to the release CDN and returns the exact bytes", async () => {
    const seen: string[] = [];
    const t: Transport = async (r) => {
      seen.push(new URL(r.url).hostname);
      return new URL(r.url).hostname === "github.com" ? redirect("https://release-assets.githubusercontent.com/blob/x.zst?sig=1") : res(200, body(new Uint8Array([1, 2, 3]), new Uint8Array([4])));
    };
    const bytes = await nodeGrammarFetch(t)("https://github.com/stencil-hq/wasm-grammars/releases/download/v1/zig.wasm.zst", 100, sig());
    expect([...bytes]).toEqual([1, 2, 3, 4]);
    expect(seen).toEqual(["github.com", "release-assets.githubusercontent.com"]);
  });

  it("refuses redirects to other hosts and http, and requests with an unpinned host, all as InvalidRequest", async () => {
    for (const to of ["https://evil.example/x", "http://objects.githubusercontent.com/x"]) {
      const t: Transport = async () => redirect(to);
      await expect(nodeGrammarFetch(t)("https://github.com/stencil-hq/x.zst", 100, sig()), to).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    let calls = 0;
    const never: Transport = async () => { calls++; return res(200); };
    await expect(nodeGrammarFetch(never)("https://example.com/x.zst", 100, sig())).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(nodeGrammarFetch(never)("http://github.com/x.zst", 100, sig())).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(calls).toBe(0);
  });

  it("enforces the pinned size cap while streaming and reports HTTP failures as TransportUnavailable", async () => {
    const big: Transport = async () => res(200, body(new Uint8Array(60), new Uint8Array(60)));
    await expect(nodeGrammarFetch(big)("https://github.com/x.zst", 100, sig())).rejects.toMatchObject({ code: "InvalidRequest", message: "the download is larger than the pinned module allows" });
    const missing: Transport = async () => res(200, null, { "content-length": "5000" });
    await expect(nodeGrammarFetch(missing)("https://github.com/x.zst", 100, sig())).rejects.toMatchObject({ code: "InvalidRequest" });
    const gone: Transport = async () => res(404);
    await expect(nodeGrammarFetch(gone)("https://github.com/x.zst", 100, sig())).rejects.toMatchObject({ code: "TransportUnavailable" });
    const loop: Transport = async (r) => redirect(r.url);
    await expect(nodeGrammarFetch(loop)("https://github.com/x.zst", 100, sig())).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("astGrammarInstall still asks for the pinned release URL with the manifest size plus framing and hands the bytes to the native verifier", async () => {
    const requested: { url: string; max: number }[] = [];
    const installed: { language: string; bytes: Uint8Array }[] = [];
    const ast = {
      grammarStatus: () => ({ release: "v9", grammars: [{ language: "zig", kind: "wasm", state: "notInstalled", file: "zig.wasm", size: 5000 }] }),
      installGrammar: (language: string, bytes: Uint8Array) => { installed.push({ language, bytes }); return { language, state: "installed" }; },
    };
    const ctx = { ast, signal: sig(), grammarFetch: () => async (url: string, max: number) => { requested.push({ url, max }); return new Uint8Array([9, 9]); } } as unknown as ToolCtx;
    const out = await astGrammarInstall({ language: "zig" }, ctx);
    expect(requested).toEqual([{ url: "https://github.com/stencil-hq/wasm-grammars/releases/download/v9/zig.wasm.zst", max: 5000 + 1_048_576 }]);
    expect(installed).toHaveLength(1);
    expect([...installed[0]!.bytes]).toEqual([9, 9]);
    expect(out.structuredContent).toMatchObject({ language: "zig", state: "installed", alreadyInstalled: false, source: "stencil-hq/wasm-grammars v9" });
  });

  it("never downloads when the setting is off", async () => {
    const ctx = { ast: { grammarStatus: () => ({ release: "v9", grammars: [] }) }, signal: sig(), grammarFetch: () => undefined } as unknown as ToolCtx;
    await expect(astGrammarInstall({ language: "zig" }, ctx)).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });
});
