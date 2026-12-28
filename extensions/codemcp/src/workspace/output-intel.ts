/**
 * Output Intelligence: a response-level condenser for the text a command printed.
 *
 * It runs on the final, already secret-masked output of a finished run. It never changes what the program wrote to its
 * pipes, files or terminal, never rewrites the command, and never touches the exit status. One safe filter is chosen per
 * run (filters are not stacked); anything it cannot classify with confidence is passed through unchanged.
 */

import { charBoundary } from "@codemcp/protocol";
import type { NativeApi } from "./native.js";

export type OutputMode = "auto" | "raw" | "optimized";
/** `codemcp-minimizer` is the native engine minimizer (`minimize_output`); everything else is passed through. */
export type FilterSource = "codemcp-minimizer" | "passthrough";

/** What the native minimizer made of a finished command's output (`changed: false` means it kept the text as is). */
export type Minimized = { text: string; changed: boolean; filter: string };
/** The native minimizer; it reads text only, so it serves the output of every shell. */
export type Minimizer = (command: string, text: string, exitCode: number | null) => Minimized;

/** The minimizer of a loaded native module; undefined when the module is absent or older than the extension. */
export function minimizeOf(api: Pick<NativeApi, "minimizeOutput"> | undefined): Minimizer | undefined {
  const f = api?.minimizeOutput;
  if (typeof f !== "function") return undefined;
  return (command, text, exitCode) => f.call(api, command, text, exitCode ?? -1);
}
export type PassthroughReason = "raw_requested" | "short" | "unknown" | "structured" | "piped" | "compound" | "truncated" | "binary" | "disabled" | "no_original" | "not_worth_it" | "budget";

export interface OutputRequest {
  command: string;
  /** Exit code of the run; `null` when it was killed or timed out. */
  exitCode: number | null;
  /** Final output, secrets already masked. */
  text: string;
  /** False when the capture was cut (head/tail kept) or the run did not finish: the text is not the whole output. */
  sourceComplete: boolean;
  outputMode: OutputMode;
  /** Approximate budget (about four characters per token). */
  maxOutputTokens?: number;
  /** Id of the stored masked copy of the complete output, only when one really exists. */
  rawMaskedArtifactId?: string;
  /** The complete masked output stays readable by another call (for example `process_output` in raw mode). */
  rawReadable?: boolean;
  /** The native minimizer; without one only the token budget can shorten the output. */
  minimize?: Minimizer | undefined;
}

export interface OutputResponse {
  text: string;
  requested: OutputMode;
  applied: "raw" | "optimized" | "passthrough";
  filterSource: FilterSource;
  filterName?: string;
  reason?: PassthroughReason;
  lossy: boolean;
  complete: boolean;
  originalBytes: number;
  responseBytes: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  rawMaskedArtifactId?: string;
}

/** Output shorter than this is never worth condensing. */
export const MIN_OPTIMIZE_BYTES = 2048;
/** `auto` keeps a condensed form only when it saves at least this share of the bytes. */
const MIN_SAVING = 0.2;
/** Environment kill switch (`CODEMCP_OUTPUT_INTEL=0`). */
const disabled = (): boolean => process.env["CODEMCP_OUTPUT_INTEL"] === "0";

export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

// ---- command classification -----------------------------------------------------------------------------------------

export type Classified = { kind: "simple"; program: string; args: string[] } | { kind: "complex"; reason: "piped" | "compound" };

/** Splits a shell line into words. Any unquoted control operator makes the line complex; this is not a shell parser. */
export function classifyCommand(command: string): Classified {
  const words: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | undefined;
  const push = (): void => {
    if (has) words.push(cur);
    cur = "";
    has = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (quote === '"' && (ch === "`" || (ch === "$" && command[i + 1] === "("))) return { kind: "complex", reason: "compound" };
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i];
      } else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (ch === "|") return { kind: "complex", reason: command[i + 1] === "|" ? "compound" : "piped" };
    else if (ch === "&" || ch === ";" || ch === "<" || ch === ">" || ch === "`" || ch === "\n" || ch === "\r" || ch === "(" || ch === ")" || ch === "{" || ch === "}") return { kind: "complex", reason: "compound" };
    else if (ch === "$" && command[i + 1] === "(") return { kind: "complex", reason: "compound" };
    else if (ch === " " || ch === "\t") push();
    else if (ch === "\\" && process.platform !== "win32" && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) return { kind: "complex", reason: "compound" };
  push();
  // Leading `VAR=value` assignments and the common `cd`-free wrappers do not change which program prints.
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string)) words.shift();
  const first = words.shift();
  if (first === undefined) return { kind: "complex", reason: "compound" };
  const program = (first.split(/[\\/]/).pop() ?? first).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
  return { kind: "simple", program, args: words };
}

// ---- guards ---------------------------------------------------------------------------------------------------------

const STRUCTURED_ARG = /^(--?(json|jsonl|ndjson|porcelain|xml|csv|tsv|null|z|print0|raw|raw-output)(=.*)?|--(format|output|reporter|message-format|log-format|output-format|template|format-output)(=.*)?|-o=?(json|yaml|jsonpath.*|custom-columns.*)|-(j|0))$/i;

function structuredArgs(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (STRUCTURED_ARG.test(a)) {
      // `--format`, `--output` and friends only mean machine output when they name a machine format.
      const m = /^--(format|output|reporter|message-format|log-format|output-format|template|format-output)(?:=(.*))?$/i.exec(a);
      if (m) {
        const v = (m[2] ?? args[i + 1] ?? "").toLowerCase();
        if (/json|yaml|xml|csv|tsv|junit|tap|sarif|porcelain|\{\{|short|oneline|%|pretty|null/.test(v)) return true;
        continue;
      }
      return true;
    }
    if (a === "-o" && /^(json|yaml|jsonpath|custom|go-template)/i.test(args[i + 1] ?? "")) return true;
  }
  return false;
}

/** What the text looks like: JSON, NDJSON, XML, binary or ordinary text. */
export function sniffFormat(text: string): "json" | "ndjson" | "xml" | "csv" | "binary" | "text" {
  if (text.includes("\u0000")) return "binary";
  const t = text.trim();
  if (t === "") return "text";
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      JSON.parse(t);
      return "json";
    } catch {
      /* fall through: maybe NDJSON or a log line that merely starts with a bracket */
    }
  }
  const lines = t.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length >= 2 && lines.every((l) => l.startsWith("{") && l.endsWith("}"))) {
    try {
      for (const l of lines.slice(0, 20)) JSON.parse(l);
      return "ndjson";
    } catch {
      /* not NDJSON */
    }
  }
  if (/^<\?xml\b/i.test(t) || /^<([A-Za-z][\w:-]*)(\s[^>]*)?>[\s\S]*<\/\1>$/.test(t)) return "xml";
  if (lines.length >= 3) {
    const n = (lines[0] as string).split(",").length;
    if (n >= 3 && lines.slice(0, 10).every((l) => l.split(",").length === n) && !/\s{2,}/.test(lines[0] as string)) return "csv";
  }
  const sample = t.slice(0, 4096);
  let odd = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0xfffd || (c < 9) || (c > 13 && c < 32 && c !== 27)) odd++;
  }
  return odd > sample.length / 50 ? "binary" : "text";
}

// ---- filters --------------------------------------------------------------------------------------------------------

const lines = (s: string): string[] => s.split(/\r?\n/);
const DIAG = /\b(error|errors|fail|failed|failure|failures|panic|panicked|fatal|exception|traceback|assert|assertion|warning|warn|denied|cannot|unable|not found|undefined|unresolved)\b/i;

// ---- budget ---------------------------------------------------------------------------------------------------------

/**
 * Keeps head, tail and every diagnostic line within a character budget. Returns `undefined` when the diagnostics alone
 * do not fit: then nothing is dropped (a summary that hides the failure is worse than a long answer).
 */
function fitBudget(text: string, maxChars: number): string | undefined {
  if (text.length <= maxChars) return text;
  const ls = lines(text);
  const keep = new Set<number>();
  let used = 0;
  const take = (i: number): void => {
    if (keep.has(i) || i < 0 || i >= ls.length) return;
    keep.add(i);
    used += (ls[i] as string).length + 1;
  };
  ls.forEach((l, i) => {
    if (DIAG.test(l)) take(i);
  });
  if (used > maxChars * 0.8) return undefined;
  const reserve = Math.floor((maxChars - used) / 2);
  let head = 0;
  for (let i = 0; i < ls.length && head + (ls[i] as string).length + 1 <= reserve * 0.5; i++) {
    head += (ls[i] as string).length + 1;
    take(i);
  }
  let tail = 0;
  for (let i = ls.length - 1; i >= 0 && tail + (ls[i] as string).length + 1 <= reserve * 0.5; i--) {
    tail += (ls[i] as string).length + 1;
    take(i);
  }
  const out: string[] = [];
  let gap = 0;
  ls.forEach((l, i) => {
    if (keep.has(i)) {
      if (gap > 0) out.push(`[… ${gap} line(s) omitted …]`);
      gap = 0;
      out.push(l);
    } else gap++;
  });
  if (![...keep].some((i) => (ls[i] as string).trim() !== "")) return headAndTail(text, maxChars);
  if (gap > 0) out.push(`[… ${gap} line(s) omitted …]`);
  return out.join("\n");
}

/** The first and last characters of a text whose lines are all too long to be kept whole, within `maxChars`. */
function headAndTail(text: string, maxChars: number): string {
  const half = Math.floor((maxChars - 50) / 2); // 50: room for the marker
  const head = text.slice(0, charBoundary(text, half));
  const tail = text.slice(charBoundary(text, text.length - half));
  return `${head}\n[… ${text.length - head.length - tail.length} character(s) omitted …]\n${tail}`;
}

// ---- entry point ----------------------------------------------------------------------------------------------------

function pass(req: OutputRequest, applied: "raw" | "passthrough", reason: PassthroughReason): OutputResponse {
  const n = Buffer.byteLength(req.text);
  const t = estimateTokens(req.text);
  return { text: req.text, requested: req.outputMode, applied, filterSource: "passthrough", reason, lossy: false, complete: req.sourceComplete, originalBytes: n, responseBytes: n, estimatedTokensBefore: t, estimatedTokensAfter: t, ...(req.rawMaskedArtifactId ? { rawMaskedArtifactId: req.rawMaskedArtifactId } : {}) };
}

/** Condenses `req.text` when that is safe and worthwhile; otherwise returns it unchanged with the reason. */
export function optimizeOutput(req: OutputRequest): OutputResponse {
  if (req.outputMode === "raw") return pass(req, "raw", "raw_requested");
  if (disabled()) return pass(req, "passthrough", "disabled");
  const original = Buffer.byteLength(req.text);
  const budget = req.maxOutputTokens !== undefined ? Math.max(256, req.maxOutputTokens * 4) : undefined;
  const mustBudget = budget !== undefined && req.text.length > budget;
  if (!req.sourceComplete) return pass(req, "passthrough", "truncated");
  if (original < MIN_OPTIMIZE_BYTES && !mustBudget && req.outputMode === "auto") return pass(req, "passthrough", "short");
  // A lossy result is only offered when the complete masked output stays reachable, unless the caller insisted.
  if (req.rawMaskedArtifactId === undefined && req.rawReadable !== true && req.outputMode === "auto") return pass(req, "passthrough", "no_original");
  const fmt = sniffFormat(req.text);
  if (fmt === "binary") return pass(req, "passthrough", "binary");
  if (fmt !== "text") return pass(req, "passthrough", "structured");
  const cls = classifyCommand(req.command);
  if (cls.kind === "complex") return pass(req, "passthrough", cls.reason);
  if (structuredArgs(cls.args)) return pass(req, "passthrough", "structured");

  const minimized = req.minimize?.(req.command, req.text, req.exitCode);
  const chosen = minimized?.changed ? minimized : undefined;
  let text = chosen?.text ?? req.text;
  let name = chosen?.filter;
  if (budget !== undefined && text.length > budget) {
    const fitted = fitBudget(text, budget);
    if (fitted === undefined) {
      if (chosen === undefined) return pass(req, "passthrough", "budget");
    } else {
      text = fitted;
      name = name === undefined ? "budget" : `${name}+budget`;
    }
  }
  if (name === undefined) return pass(req, "passthrough", "unknown");
  const bytes = Buffer.byteLength(text);
  if (req.outputMode === "auto" && budget === undefined && (original - bytes) / original < MIN_SAVING) return pass(req, "passthrough", "not_worth_it");
  if (bytes >= original) return pass(req, "passthrough", "not_worth_it");
  return { text, requested: req.outputMode, applied: "optimized", filterSource: chosen ? "codemcp-minimizer" : "passthrough", filterName: name, lossy: true, complete: false, originalBytes: original, responseBytes: bytes, estimatedTokensBefore: estimateTokens(req.text), estimatedTokensAfter: estimateTokens(text), ...(req.rawMaskedArtifactId ? { rawMaskedArtifactId: req.rawMaskedArtifactId } : {}) };
}
