/**
 * Output Intelligence: a response-level condenser for the text a command printed.
 *
 * It runs on the final, already secret-masked output of a finished run. It never changes what the program wrote to its
 * pipes, files or terminal, never rewrites the command, and never touches the exit status. One safe filter is chosen per
 * run (filters are not stacked); anything it cannot classify with confidence is passed through unchanged.
 */

export type OutputMode = "auto" | "raw" | "optimized";
export type FilterSource = "codemcp-native" | "passthrough";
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

/** A filter returns the condensed text, or `undefined` when it does not recognise the output. */
type Filter = (c: { program: string; args: string[]; exitCode: number | null; text: string }) => { name: string; text: string } | undefined;

const lines = (s: string): string[] => s.split(/\r?\n/);
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const stripAnsi = (s: string): string => s.replace(ANSI, "");
const DIAG = /\b(error|errors|fail|failed|failure|failures|panic|panicked|fatal|exception|traceback|assert|assertion|warning|warn|denied|cannot|unable|not found|undefined|unresolved)\b/i;

/** `git status` (long format): drops the usage hints and blank lines; branch, paths and states stay. */
const gitStatus: Filter = ({ program, args, text }) => {
  if (program !== "git" || args[0] !== "status") return undefined;
  if (args.some((a) => a === "-s" || a === "--short" || a === "--porcelain" || a.startsWith("--porcelain") || a === "-z" || a === "-sb" || a === "--branch")) return undefined;
  const ls = lines(text);
  if (!ls.some((l) => /^On branch |^HEAD detached|^Changes (not staged|to be committed)|^Untracked files:|^nothing to commit/.test(l))) return undefined;
  const kept = ls.filter((l) => !/^\s+\(use "git /.test(l) && !/^\s+\(commit or discard/.test(l) && l.trim() !== "");
  return { name: "git-status", text: kept.join("\n") };
};

/** `cargo build|check|clippy|test|run`: progress lines are folded into a count; diagnostics and results stay. */
const cargo: Filter = ({ program, args, exitCode, text }) => {
  if (program !== "cargo") return undefined;
  const sub = args.find((a) => !a.startsWith("+") && !a.startsWith("-"));
  if (!["build", "check", "clippy", "test", "run", "b", "c", "t", "r", "bench", "doc"].includes(sub ?? "")) return undefined;
  const out: string[] = [];
  let progress = 0;
  let okTests = 0;
  const ls = lines(stripAnsi(text));
  for (const l of ls) {
    if (/^\s*(Compiling|Downloaded|Downloading|Fresh|Updating|Locking|Adding|Blocking|Unpacking|Checking|Documenting|Packaging|Verifying)\s/.test(l)) progress++;
    else if (/^test .+ \.\.\. ok$/.test(l)) okTests++;
    else if (/^test .+ \.\.\. ignored/.test(l)) okTests++;
    else out.push(l);
  }
  if (progress === 0 && okTests === 0) return undefined;
  const head: string[] = [];
  if (progress > 0) head.push(`[cargo: ${progress} progress line(s) omitted]`);
  if (okTests > 0) head.push(`[${okTests} passing or ignored test line(s) omitted]`);
  const body = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (exitCode !== 0 && body === "") return undefined;
  return { name: "cargo", text: `${head.join("\n")}\n${body}` };
};

/** `go test`: run/pause/pass chatter is dropped, failures and package results stay. */
const goTest: Filter = ({ program, args, text }) => {
  if (program !== "go" || args[0] !== "test") return undefined;
  if (args.includes("-json")) return undefined;
  const ls = lines(text);
  if (!ls.some((l) => /^(=== RUN|--- (PASS|FAIL)|ok\s|FAIL\b|PASS$)/.test(l))) return undefined;
  const kept = ls.filter((l) => !/^=== (RUN|PAUSE|CONT|NAME)\b/.test(l) && !/^\s*--- PASS:/.test(l) && l !== "PASS");
  return { name: "go-test", text: kept.join("\n").replace(/\n{3,}/g, "\n\n") };
};

/** `pytest`: collection header, progress dots and PASSED rows go; failures, errors and the summary stay. */
const pytest: Filter = ({ program, args, exitCode, text }) => {
  const isPytest = program === "pytest" || program === "py.test" || ((program === "python" || program === "python3" || program === "py") && args[0] === "-m" && args[1] === "pytest");
  if (!isPytest) return undefined;
  if (args.some((a) => a.startsWith("--junit") || a === "--json-report")) return undefined;
  const ls = lines(text);
  if (!ls.some((l) => /^=+ .*(test session starts|passed|failed|error)/.test(l) || /^\S*\.py [.FEsx]+/.test(l))) return undefined;
  const kept: string[] = [];
  let section: "header" | "body" = "header";
  for (const l of ls) {
    if (/^=+ test session starts =+$/.test(l)) {
      section = "header";
      continue;
    }
    if (section === "header") {
      if (/^(platform|rootdir|plugins|cachedir|configfile|collected|collecting|benchmark|hypothesis|testpaths)\b/.test(l) || l.trim() === "") continue;
      section = "body";
    }
    if (/^\S*\.py\s+[.FEsxX]+\s*(\[\s*\d+%\])?$/.test(l) || /^[.FEsxX]+\s*(\[\s*\d+%\])?$/.test(l)) continue;
    if (exitCode === 0 && /\bPASSED\b/.test(l)) continue;
    kept.push(l);
  }
  const body = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (body === "") return undefined;
  return { name: "pytest", text: body };
};

/** `vitest` / `jest`: passing-file chatter is dropped; failures and the totals stay. */
const jsTests: Filter = ({ program, args, text }) => {
  const runner = program === "vitest" || program === "jest" || ((program === "npx" || program === "pnpm" || program === "yarn" || program === "bunx") && args.some((a) => a === "vitest" || a === "jest"));
  if (!runner) return undefined;
  if (args.some((a) => /^--reporter=?(json|junit|tap|dot)?/.test(a) && /json|junit|tap/.test(a))) return undefined;
  const ls = lines(stripAnsi(text));
  if (!ls.some((l) => /^\s*(Test Files|Tests)\s+\d+|^\s*(✓|✔|PASS|FAIL|×|✗)\s/.test(l))) return undefined;
  const kept = ls.filter((l) => !/^\s*(✓|✔)\s/.test(l) && !/^\s*PASS\s/.test(l) && l.trim() !== "");
  return { name: "js-tests", text: kept.join("\n") };
};

const FILTERS: readonly Filter[] = [gitStatus, cargo, goTest, pytest, jsTests];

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
  if (gap > 0) out.push(`[… ${gap} line(s) omitted …]`);
  return out.join("\n");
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
  if (req.rawMaskedArtifactId === undefined && req.outputMode === "auto") return pass(req, "passthrough", "no_original");
  const fmt = sniffFormat(req.text);
  if (fmt === "binary") return pass(req, "passthrough", "binary");
  if (fmt !== "text") return pass(req, "passthrough", "structured");
  const cls = classifyCommand(req.command);
  if (cls.kind === "complex") return pass(req, "passthrough", cls.reason);
  if (structuredArgs(cls.args)) return pass(req, "passthrough", "structured");

  let chosen: { name: string; text: string } | undefined;
  for (const f of FILTERS) {
    chosen = f({ program: cls.program, args: cls.args, exitCode: req.exitCode, text: req.text });
    if (chosen) break;
  }
  let text = chosen?.text ?? req.text;
  let name = chosen?.name;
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
  return { text, requested: req.outputMode, applied: "optimized", filterSource: "codemcp-native", filterName: name, lossy: true, complete: false, originalBytes: original, responseBytes: bytes, estimatedTokensBefore: estimateTokens(req.text), estimatedTokensAfter: estimateTokens(text), ...(req.rawMaskedArtifactId ? { rawMaskedArtifactId: req.rawMaskedArtifactId } : {}) };
}
