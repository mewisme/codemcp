import { ProtocolError } from "@codemcp/protocol";
import type { GrammarState } from "./ast.js";
import type { ToolCtx } from "./catalog.js";
import type { ToolResult } from "./files.js";

/** Downloads one pinned asset. Injected so tests never need the network. */
export type GrammarFetch = (url: string, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;

const ASSET_ORIGIN = "https://github.com/stencil-hq/wasm-grammars/releases/download/";
/** Hosts a release download may be redirected to; anything else is refused before it is requested. */
const REDIRECT_HOSTS = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 90_000;
const inFlight = new Map<string, Promise<GrammarState>>();

const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });

/** Fetches with Node's `fetch`: HTTPS only, redirects followed by hand and only to GitHub's release hosts, size bounded. */
export function nodeGrammarFetch(): GrammarFetch {
  return async (url, maxBytes, signal) => {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = new URL(target);
      if (u.protocol !== "https:" || !REDIRECT_HOSTS.includes(u.hostname)) throw new ProtocolError("InvalidRequest", "grammar downloads are only allowed from the pinned release host");
      const res = await fetch(u, { redirect: "manual", signal, headers: { accept: "application/octet-stream" } });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get("location");
        if (!next) throw new ProtocolError("TransportUnavailable", "the download redirected without a target");
        target = new URL(next, u).toString();
        continue;
      }
      if (!res.ok || !res.body) throw new ProtocolError("TransportUnavailable", `the grammar download failed (HTTP ${res.status})`);
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > maxBytes) throw new ProtocolError("InvalidRequest", "the download is larger than the pinned module allows");
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.length;
        if (total > maxBytes) throw new ProtocolError("InvalidRequest", "the download is larger than the pinned module allows");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    throw new ProtocolError("TransportUnavailable", "too many redirects");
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
  let pending = inFlight.get(language);
  if (!pending) {
    const url = `${ASSET_ORIGIN}${report.release}/${g.file}.zst`;
    const signal = AbortSignal.any([c.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    // a compressed module is never larger than the module plus zstd framing
    pending = fetcher(url, g.size + 1_048_576, signal).then((bytes) => c.ast!.installGrammar(language, bytes)).finally(() => inFlight.delete(language));
    inFlight.set(language, pending);
  }
  const done = await pending;
  return result({ ...done, alreadyInstalled: false, source: `stencil-hq/wasm-grammars ${report.release}` }, `Installed the ${language} grammar (${g.size} bytes, SHA-256 verified).`);
}
