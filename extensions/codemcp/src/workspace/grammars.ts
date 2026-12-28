import { ProtocolError } from "@codemcp/protocol";
import type { GrammarState } from "./ast.js";
import type { ToolCtx } from "./catalog.js";
import type { ToolResult } from "./files.js";
import { AssetError } from "./assets/errors.js";
import { fetchChecked, GITHUB_DOWNLOAD_HOSTS, nodeTransport, type NetPolicy, type Transport } from "./assets/net.js";
import { anySignal } from "./abort-any.js";

/** Downloads one pinned asset. Injected so tests never need the network. */
export type GrammarFetch = (url: string, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;

const ASSET_ORIGIN = "https://github.com/stencil-hq/wasm-grammars/releases/download/";
/** Hosts a release download may be redirected to; anything else is refused before it is requested. */
const REDIRECT_HOSTS: readonly string[] = GITHUB_DOWNLOAD_HOSTS;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 90_000;
/** One download shared by every call that waits for its language; it is stopped when the last of them leaves. */
interface Download {
  done: Promise<GrammarState>;
  stop: AbortController;
  waiting: number;
}
const inFlight = new Map<string, Download>();

/** Waits for a shared download until it ends or this caller is cancelled. */
async function waitFor(d: Download, signal: AbortSignal): Promise<GrammarState> {
  const left = new AbortController();
  d.waiting++;
  try {
    return await Promise.race([
      d.done,
      new Promise<never>((_, reject) => {
        const cancel = (): void => reject(new ProtocolError("Cancelled", "cancelled"));
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true, signal: left.signal });
      }),
    ]);
  } finally {
    left.abort();
    if (--d.waiting === 0) d.stop.abort();
  }
}

const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });

/**
 * Fetches through the shared bounded downloader (assets/net.ts): HTTPS only, redirects followed by hand and only to
 * GitHub's release hosts, the body counted against `maxBytes` as it streams, idle and header timeouts. The pinned manifest,
 * the SHA-256 and the native install stay exactly as they were: this only moves bytes.
 */
export function nodeGrammarFetch(transport: Transport = nodeTransport()): GrammarFetch {
  const policy: NetPolicy = { transport, allowedHosts: REDIRECT_HOSTS, maxRedirects: MAX_REDIRECTS, headerTimeoutMs: 30_000, idleTimeoutMs: 60_000, userAgent: "codemcp-vscode-grammars" };
  return async (url, maxBytes, signal) => {
    let first: URL;
    try {
      first = new URL(url);
    } catch {
      throw new ProtocolError("InvalidRequest", "grammar downloads are only allowed from the pinned release host");
    }
    if (first.protocol !== "https:" || !REDIRECT_HOSTS.includes(first.hostname)) throw new ProtocolError("InvalidRequest", "grammar downloads are only allowed from the pinned release host");
    try {
      const res = await fetchChecked(url, policy, signal, { accept: "application/octet-stream" });
      try {
        if (res.status !== 200) throw new ProtocolError("TransportUnavailable", `the grammar download failed (HTTP ${res.status})`);
        const parts: Buffer[] = [];
        for await (const chunk of res.chunks(maxBytes)) parts.push(Buffer.from(chunk));
        return Buffer.concat(parts);
      } finally {
        res.dispose();
      }
    } catch (e) {
      if (!(e instanceof AssetError)) throw e;
      switch (e.code) {
        case "too_large": throw new ProtocolError("InvalidRequest", "the download is larger than the pinned module allows");
        case "cancelled": throw new ProtocolError("Cancelled", "cancelled");
        case "redirect_refused":
        case "host_not_allowed":
        case "insecure_url": throw new ProtocolError("InvalidRequest", "grammar downloads are only allowed from the pinned release host");
        default: throw new ProtocolError("TransportUnavailable", e.message);
      }
    }
  };
}

/** `ast_grammars`: the state of every language's grammar (linked, installed, not installed, invalid). */
export function astGrammars(a: Record<string, unknown>, c: ToolCtx): ToolResult {
  if (!c.ast) throw new ProtocolError("UnsupportedCapability", "grammars need the native module, which is unavailable");
  const report = c.ast.grammarStatus();
  const only = typeof a["state"] === "string" ? a["state"] : undefined;
  const list = report.grammars.filter((g) => only === undefined || g.state === only);
  const count = (s: GrammarState["state"]): number => report.grammars.filter((g) => g.state === s).length;
  return result(
    { release: report.release, total: report.grammars.length, linked: count("linked"), installed: count("installed"), notInstalled: count("notInstalled"), invalid: count("invalid"), downloadsAllowed: c.grammarFetch?.() !== undefined, grammars: list },
    `${report.grammars.length} languages: ${count("linked")} linked, ${count("installed")} installed, ${count("notInstalled")} not installed, ${count("invalid")} invalid.`,
  );
}

/** `ast_grammar_install`: downloads one pinned grammar asset, verifies it and installs it. Needs approval and the setting. */
export async function astGrammarInstall(a: Record<string, unknown>, c: ToolCtx): Promise<ToolResult> {
  if (!c.ast) throw new ProtocolError("UnsupportedCapability", "grammars need the native module, which is unavailable");
  const fetcher = c.grammarFetch?.();
  if (!fetcher) throw new ProtocolError("UnsupportedCapability", "grammar downloads are turned off (setting codemcp.ast.downloadGrammars)");
  const language = typeof a["language"] === "string" ? a["language"] : "";
  const report = c.ast.grammarStatus();
  const g = report.grammars.find((x) => x.language === language);
  if (!g) throw new ProtocolError("InvalidRequest", `no such language: ${language}`);
  if (g.kind === "native") throw new ProtocolError("InvalidRequest", `${language} is linked into CodeMCP and needs no installation`);
  if (g.state === "installed") return result({ ...g, alreadyInstalled: true }, `${language} is already installed and verified.`);
  if (!g.file || g.size === undefined) throw new ProtocolError("Internal", "the grammar manifest is incomplete");
  let download = inFlight.get(language);
  // One that nobody waits for any more is being stopped: it is not joined.
  if (!download || download.stop.signal.aborted) {
    const url = `${ASSET_ORIGIN}${report.release}/${g.file}.zst`;
    const stop = new AbortController();
    const signal = anySignal([stop.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    // a compressed module is never larger than the module plus zstd framing
    const done = fetcher(url, g.size + 1_048_576, signal)
      .then((bytes) => {
        if (stop.signal.aborted) throw new ProtocolError("Cancelled", "cancelled");
        return c.ast!.installGrammar(language, bytes);
      })
      .finally(() => { if (inFlight.get(language) === own) inFlight.delete(language); });
    const own: Download = { done, stop, waiting: 0 };
    download = own;
    inFlight.set(language, own);
  }
  const done = await waitFor(download, c.signal);
  return result({ ...done, alreadyInstalled: false, source: `stencil-hq/wasm-grammars ${report.release}` }, `Installed the ${language} grammar (${g.size} bytes, SHA-256 verified).`);
}
