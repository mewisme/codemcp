/**
 * Semantic output filters used by the output optimizer (`output-intel.ts`). Each recognises one tool's console output
 * and returns a shorter text that keeps failures, errors, warnings and the result line; `undefined` means "not mine".
 *
 * Provenance (see `docs/development/upstream-sources.md`):
 * - `cargo`, `cargo test`, `tsc`, `vitest`/`jest` are re-implemented in TypeScript from rtk-ai/rtk@771733e79b5c1b654554a9344cabd14c75f32db1
 *   (`src/cmds/rust/cargo_cmd.rs`, `src/cmds/js/tsc_cmd.rs`, `src/cmds/js/vitest_cmd.rs`), the Apache-2.0 `rtk` crate. Only
 *   that crate's filter files were used; the BUSL-1.1 `engine/` and `proxy/` directories are not used. Changed: the
 *   `tee` hints and JSON-diagnostic paths are dropped (structured output is never filtered), and a run whose result
 *   cannot be explained from the recognised lines is passed through instead of summarised.
 * - `pytest` is the algorithm of can1357/oh-my-pi@0a7b644 `crates/shell/src/minimizer/filters/python.rs` (MIT), itself an
 *   adaptation of rtk's pytest filter.
 * - `git status`, `go test` are CodeMCP's own.
 */

export type FilterSourceName = "rtk-oss" | "omp-minimizer" | "codemcp-native";

export interface FilterInput {
  program: string;
  args: string[];
  exitCode: number | null;
  text: string;
}

export interface FilterOutput {
  name: string;
  source: FilterSourceName;
  text: string;
}

export type Filter = (c: FilterInput) => FilterOutput | undefined;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
export const stripAnsi = (s: string): string => s.replace(ANSI, "");
const lines = (s: string): string[] => s.split(/\r?\n/);
const truncate = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 3))}...`);

/** RTK `CAP_ERRORS` and `CAP_WARNINGS`. */
const CAP_ERRORS = 20;
const CAP_WARNINGS = 10;

// ---- cargo (rtk) ------------------------------------------------------------------------------------------------------

const CARGO_SUBS: Record<string, string> = { build: "build", b: "build", check: "check", c: "check", clippy: "clippy", test: "test", t: "test" };

function cargoBuild(label: string, exitCode: number | null, output: string): string | undefined {
  let compiled = 0;
  let warnings = 0;
  let errors = 0;
  let finished: string | undefined;
  const blocks: string[][] = [];
  let current: string[] = [];
  let inBlock = false;
  for (const line of lines(output)) {
    const t = line.trimStart();
    // should_skip
    if (t.startsWith("Compiling") || t.startsWith("Checking")) {
      compiled++;
      continue;
    }
    if (t.startsWith("Downloading") || t.startsWith("Downloaded")) continue;
    if (t.startsWith("Finished")) {
      finished = t;
      continue;
    }
    if (line.startsWith("warning:") && line.includes("generated") && line.includes("warning")) continue;
    if ((line.startsWith("error:") || line.startsWith("error[")) && (line.includes("aborting due to") || line.includes("could not compile"))) continue;
    // is_block_start
    const start = line.startsWith("error[") || line.startsWith("error:") ? "error" : line.startsWith("warning:") || line.startsWith("warning[") ? "warning" : undefined;
    if (start) {
      if (start === "error") errors++;
      else warnings++;
      if (inBlock && current.length > 0) {
        blocks.push(current);
        current = [];
      }
      inBlock = true;
      current.push(line);
    } else if (inBlock) {
      if (!(line.trim() === "" && current.length > 3)) current.push(line);
      else {
        blocks.push(current);
        current = [];
        inBlock = false;
      }
    }
  }
  if (current.length > 0) blocks.push(current);
  if (errors === 0 && warnings === 0) {
    if (exitCode !== 0) return undefined; // a failure we cannot explain from diagnostics: keep everything
    const summary = `cargo ${label} (${compiled} crates compiled)\n${finished ? `${finished}\n` : ""}`;
    return summary.length < output.length ? summary : output;
  }
  let out = `cargo ${label}: ${errors} errors, ${warnings} warnings (${compiled} crates)\n`;
  blocks.slice(0, CAP_ERRORS).forEach((b, i, a) => {
    out += `${b.join("\n")}\n`;
    if (i < blocks.length - 1) out += "\n";
    void a;
  });
  if (blocks.length > CAP_ERRORS) out += `\n… +${blocks.length - CAP_ERRORS} more issues\n`;
  return out.trim();
}

const TEST_RESULT = /test result: (\w+)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;\s+(\d+) measured;\s+(\d+) filtered out(?:;\s+finished in ([\d.]+)s)?/;

function cargoTest(output: string): string | undefined {
  const failures: string[] = [];
  const summary: string[] = [];
  let inFailure = false;
  let cur: string[] = [];
  for (const line of lines(output)) {
    const t = line.trimStart();
    if (t.startsWith("Compiling") || t.startsWith("Downloading") || t.startsWith("Downloaded") || t.startsWith("Finished")) continue;
    if (line.startsWith("running ") || (line.startsWith("test ") && line.endsWith("... ok"))) continue;
    if (line === "failures:") {
      inFailure = true;
      continue;
    }
    if (inFailure) {
      if (line.startsWith("test result:")) {
        inFailure = false;
        summary.push(line);
      } else if (line.startsWith("    ") || line.startsWith("---- ")) cur.push(line);
      else if (line.trim() === "" && cur.length > 0) {
        failures.push(cur.join("\n"));
        cur = [];
      } else if (line.trim() !== "") cur.push(line);
    }
    if (!inFailure && line.startsWith("test result:")) summary.push(line);
  }
  if (cur.length > 0) failures.push(cur.join("\n"));
  let result = "";
  if (failures.length === 0 && summary.length > 0) {
    let passed = 0, ignored = 0, filtered = 0, suites = 0, secs = 0, hasDur = true, all = true;
    for (const l of summary) {
      const m = TEST_RESULT.exec(l);
      if (!m || m[1] !== "ok") {
        all = false;
        break;
      }
      passed += Number(m[2]);
      ignored += Number(m[4]);
      filtered += Number(m[6]);
      suites++;
      if (m[7] === undefined) hasDur = false;
      else secs += Number(m[7]);
    }
    if (all && suites > 0) {
      const parts = [`${passed} passed`];
      if (ignored > 0) parts.push(`${ignored} ignored`);
      if (filtered > 0) parts.push(`${filtered} filtered out`);
      return `cargo test: ${parts.join(", ")} (${suites === 1 ? "1 suite" : `${suites} suites`}${hasDur ? `, ${secs.toFixed(2)}s` : ""})`;
    }
    return summary.join("\n");
  }
  if (failures.length > 0) {
    result += `FAILURES (${failures.length}):\n`;
    failures.slice(0, CAP_WARNINGS).forEach((f, i) => {
      result += `${i + 1}. ${truncate(f, 200)}\n`;
    });
    if (failures.length > CAP_WARNINGS) result += `\n… +${failures.length - CAP_WARNINGS} more failures\n`;
    result += "\n";
  }
  for (const l of summary) result += `${l}\n`;
  result = result.trim();
  if (result === "") {
    // compile errors: reuse the build filter, as rtk does; anything else is not explained, so keep it
    if (/^\s*error(\[|:)/m.test(output)) return cargoBuild("test", 1, output);
    return undefined;
  }
  return result;
}

export const cargo: Filter = ({ program, args, exitCode, text }) => {
  if (program !== "cargo") return undefined;
  const sub = args.find((a) => !a.startsWith("+") && !a.startsWith("-"));
  const label = sub ? CARGO_SUBS[sub] : undefined;
  if (!label) return undefined;
  const clean = stripAnsi(text);
  const out = label === "test" ? cargoTest(clean) : cargoBuild(label, exitCode, clean);
  return out === undefined || out === clean ? undefined : { name: `cargo-${label}`, source: "rtk-oss", text: out };
};

// ---- tsc (rtk) --------------------------------------------------------------------------------------------------------

const TSC_ERROR = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
const TSC_PRETTY = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
const TSC_GLOBAL = /^(error|warning)\s+(TS\d+):\s+(.+)$/;

function parseTsc(line: string): { file?: string; line?: number; code: string; message: string } | undefined {
  let m = TSC_ERROR.exec(line) ?? TSC_PRETTY.exec(line);
  if (m) return { file: m[1] as string, line: Number(m[2]), code: m[5] as string, message: m[6] as string };
  m = TSC_GLOBAL.exec(line);
  return m ? { code: m[2] as string, message: m[3] as string } : undefined;
}

export const tsc: Filter = ({ program, args, text }) => {
  const isTsc = program === "tsc" || ((program === "npx" || program === "pnpm" || program === "yarn" || program === "bunx") && args.includes("tsc")) || (program === "pnpm" && args[0] === "exec" && args[1] === "tsc");
  if (!isTsc) return undefined;
  const ls = lines(stripAnsi(text));
  interface E { file?: string; line?: number; code: string; message: string; ctx: string[] }
  const errs: E[] = [];
  for (let i = 0; i < ls.length; ) {
    const d = parseTsc(ls[i] as string);
    if (!d) {
      i++;
      continue;
    }
    const e: E = { ...d, ctx: [] };
    i++;
    while (i < ls.length) {
      const n = ls[i] as string;
      if (n !== "" && (n.startsWith("  ") || n.startsWith("\t")) && !parseTsc(n)) {
        e.ctx.push(n.trim());
        i++;
      } else break;
    }
    errs.push(e);
  }
  if (errs.length === 0) return /Found 0 errors/.test(text) ? { name: "tsc", source: "rtk-oss", text: "TypeScript: No errors found" } : undefined;
  const byFile = new Map<string, E[]>();
  for (const e of errs) if (e.file !== undefined) byFile.set(e.file, [...(byFile.get(e.file) ?? []), e]);
  const globals = errs.filter((e) => e.file === undefined);
  const codes = new Map<string, number>();
  for (const e of errs) codes.set(e.code, (codes.get(e.code) ?? 0) + 1);
  let out = byFile.size === 0 ? `TypeScript: ${errs.length} errors\n` : `TypeScript: ${errs.length} errors in ${byFile.size} files\n`;
  const top = [...codes].sort((a, b) => b[1] - a[1]);
  if (top.length > 1) out += `Top codes: ${top.slice(0, 5).map(([c, n]) => `${c} (${n}x)`).join(", ")}\n\n`;
  if (globals.length > 0) {
    out += `global (${globals.length} errors)\n`;
    for (const e of globals) {
      out += `  ${e.code} ${truncate(e.message, 120)}\n`;
      for (const c of e.ctx) out += `    ${truncate(c, 120)}\n`;
    }
    out += "\n";
  }
  for (const [file, list] of [...byFile].sort((a, b) => b[1].length - a[1].length)) {
    out += `${file} (${list.length} errors)\n`;
    for (const e of list) {
      out += `  L${e.line ?? 0}: ${e.code} ${truncate(e.message, 120)}\n`;
      for (const c of e.ctx) out += `    ${truncate(c, 120)}\n`;
    }
    out += "\n";
  }
  return { name: "tsc", source: "rtk-oss", text: out.trim() };
};

// ---- vitest / jest (rtk) ----------------------------------------------------------------------------------------------

export const jsTests: Filter = ({ program, args, exitCode, text }) => {
  const runner = program === "vitest" || program === "jest" || ((program === "npx" || program === "pnpm" || program === "yarn" || program === "bunx") && args.some((a) => a === "vitest" || a === "jest"));
  if (!runner) return undefined;
  if (args.some((a) => /^--reporter(=|$)/.test(a) && /json|junit|tap/.test(a))) return undefined;
  const clean = stripAnsi(text);
  const m = /Tests\s+(?:(\d+)\s+failed\s+\|\s+)?(\d+)\s+passed/.exec(clean);
  if (!m) return undefined;
  const failed = Number(m[1] ?? 0);
  const passed = Number(m[2]);
  if ((exitCode ?? 1) !== 0 && failed === 0) return undefined; // failed for a reason the counts do not show
  const d = /Duration\s+([\d.]+)(ms|s)/.exec(clean);
  const ms = d ? (d[2] === "ms" ? Math.trunc(Number(d[1])) : Math.trunc(Number(d[1]) * 1000)) : undefined;
  let out = `Tests: ${passed + failed} total, ${passed} passed, ${failed} failed${ms !== undefined ? ` (${ms}ms)` : ""}\n`;
  if (failed > 0) {
    const ls = lines(clean);
    const fails: string[][] = [];
    for (let i = 0; i < ls.length; ) {
      const l = ls[i] as string;
      if (l.includes("[x]") || l.includes("FAIL")) {
        const block = [l];
        i++;
        while (i < ls.length && (ls[i] as string).startsWith("  ")) {
          block.push((ls[i] as string).trim());
          i++;
        }
        fails.push(block);
      } else i++;
    }
    if (fails.length === 0) return undefined; // counts without the failure details: keep the original
    fails.slice(0, CAP_WARNINGS).forEach((b, i) => {
      out += `${i + 1}. ${b.join("\n   ")}\n`;
    });
    if (fails.length > CAP_WARNINGS) out += `… +${fails.length - CAP_WARNINGS} more failures\n`;
  }
  return { name: "vitest", source: "rtk-oss", text: out.trim() };
};

// ---- pytest (oh-my-pi / rtk) ------------------------------------------------------------------------------------------

const MAX_PYTEST_FAILURES = 10;
const SUMMARY_PART = /^(\d+) (passed|failed|errors?|skipped|warnings?|xfailed|xpassed)/;

const isFailureHeader = (t: string): boolean => t.startsWith("_") && t.endsWith("_") && t.includes("test");
const isErrorBanner = (t: string): boolean => t.startsWith("_") && t.endsWith("_") && t.replace(/^_+|_+$/g, "").trim().startsWith("ERROR ");
const isSummaryHeader = (t: string): boolean => t.includes("short test summary info") || t.includes("warnings summary");
const looksLikeSummaryPart = (p: string): boolean => p === "no tests ran" || SUMMARY_PART.test(p);
function isSummaryLine(t: string): boolean {
  const hasStatus = /passed|failed|error|skipped|warnings|no tests ran/.test(t);
  if (t.startsWith("=")) return hasStatus;
  return hasStatus && t.includes(" in ") && t.split(",").every((p) => looksLikeSummaryPart(p.trim()));
}
const compactSummary = (t: string): string => (t.startsWith("=") ? t.replace(/^=+|=+$/g, "").trim() : t);
const isSectionDelimiter = (t: string): boolean => t.length >= 6 && /^[_=-]+$/.test(t);
const PROGRESS_CHARS = /^[.sSxXfFE]*$/;
function isVerbosePass(t: string): boolean {
  if (!t.includes("::")) return false;
  if (t.startsWith("XFAIL ") || t.startsWith("XPASS ")) return false;
  return t.split(/\s+/).some((p) => p === "PASSED" || p === "SKIPPED" || p === "XPASS" || p === "XFAIL");
}
function isProgressLine(t: string): boolean {
  const m = /^(\S+)\s+(.*)$/.exec(t);
  return !!m && /\.py$/i.test(m[1] as string) && PROGRESS_CHARS.test((m[2] as string).trim());
}
const isPassNoise = (t: string): boolean =>
  t === "" || t.includes("test session starts") || /^(collecting |collected |rootdir:|configfile:|plugins:|platform |cachedir:)/.test(t) || isVerbosePass(t) || isProgressLine(t) || PROGRESS_CHARS.test(t);
const startsFailure = (t: string): boolean => isFailureHeader(t) || t.startsWith("E   ") || t.startsWith("ERROR at ") || t.startsWith("FAILED ");
const hasContent = (s: string): boolean => s.trim() !== "";

function pytestSuccess(input: string): string {
  let out = "";
  let summary = "";
  for (const line of lines(input)) {
    const t = line.trim();
    if (isSummaryHeader(t)) {
      summary += `${line}\n`;
      out += `${line}\n`;
    } else if (isSummaryLine(t)) {
      summary += `pytest: ${compactSummary(t)}\n`;
      out += `pytest: ${compactSummary(t)}\n`;
    } else if (!isPassNoise(t)) out += `${line}\n`;
  }
  if (hasContent(out)) return out;
  if (hasContent(summary)) return summary;
  return lines(input).slice(-20).join("\n");
}

function pytestFiltered(input: string, exitCode: number): string {
  if (exitCode === 0) return pytestSuccess(input);
  let out = "";
  let inFailure = false;
  let failureBlocks = 0;
  let errorBlocks = 0;
  let suppressing = false;
  for (const line of lines(input)) {
    const t = line.trim();
    if (isSummaryHeader(t)) {
      inFailure = false;
      suppressing = false;
      out += `${line}\n`;
      continue;
    }
    if (isSummaryLine(t)) {
      inFailure = false;
      suppressing = false;
      out += `pytest: ${compactSummary(t)}\n`;
      continue;
    }
    if (t.startsWith("XFAIL ") || t.startsWith("XPASS ")) {
      inFailure = false;
      suppressing = false;
      out += `${line}\n`;
      continue;
    }
    const banner = isErrorBanner(t);
    if (banner || isFailureHeader(t)) {
      inFailure = true;
      if (banner) suppressing = ++errorBlocks > MAX_PYTEST_FAILURES;
      else suppressing = ++failureBlocks > MAX_PYTEST_FAILURES;
      if (!suppressing) out += `${line}\n`;
      continue;
    }
    if (startsFailure(t)) {
      inFailure = true;
      if (!suppressing) out += `${line}\n`;
      continue;
    }
    if (inFailure) {
      if (isSectionDelimiter(t) && !startsFailure(t)) {
        inFailure = false;
        continue;
      }
      if (!suppressing && !isPassNoise(t)) out += `${line}\n`;
      continue;
    }
    if (t.startsWith("FAILED ") || t.startsWith("ERROR ")) out += `${line}\n`;
  }
  if (errorBlocks > MAX_PYTEST_FAILURES) out += `[…${errorBlocks - MAX_PYTEST_FAILURES} errors elided…]\n`;
  if (failureBlocks > MAX_PYTEST_FAILURES) out += `[…${failureBlocks - MAX_PYTEST_FAILURES} failures elided…]\n`;
  return hasContent(out) ? out : input;
}

export const pytest: Filter = ({ program, args, exitCode, text }) => {
  const isPytest = program === "pytest" || program === "py.test" || ((program === "python" || program === "python3" || program === "py") && args[0] === "-m" && args[1] === "pytest");
  if (!isPytest) return undefined;
  if (args.some((a) => a.startsWith("--junit") || a === "--json-report")) return undefined;
  const clean = stripAnsi(text);
  if (!lines(clean).some((l) => isSummaryLine(l.trim()) || l.includes("test session starts"))) return undefined;
  const out = pytestFiltered(clean, exitCode ?? 1).trim();
  return out === "" || out === clean.trim() ? undefined : { name: "pytest", source: "omp-minimizer", text: out };
};

// ---- CodeMCP's own ----------------------------------------------------------------------------------------------------

/** `git status` (long format): drops the usage hints and blank lines; branch, paths and states stay. */
export const gitStatus: Filter = ({ program, args, text }) => {
  if (program !== "git" || args[0] !== "status") return undefined;
  if (args.some((a) => a === "-s" || a === "--short" || a === "--porcelain" || a.startsWith("--porcelain") || a === "-z" || a === "-sb" || a === "--branch")) return undefined;
  const ls = lines(text);
  if (!ls.some((l) => /^On branch |^HEAD detached|^Changes (not staged|to be committed)|^Untracked files:|^nothing to commit/.test(l))) return undefined;
  const kept = ls.filter((l) => !/^\s+\(use "git /.test(l) && !/^\s+\(commit or discard/.test(l) && l.trim() !== "");
  return { name: "git-status", source: "codemcp-native", text: kept.join("\n") };
};

/** `go test`: run/pause/pass chatter is dropped, failures and package results stay. */
export const goTest: Filter = ({ program, args, text }) => {
  if (program !== "go" || args[0] !== "test") return undefined;
  if (args.includes("-json")) return undefined;
  const ls = lines(text);
  if (!ls.some((l) => /^(=== RUN|--- (PASS|FAIL)|ok\s|FAIL\b|PASS$)/.test(l))) return undefined;
  const kept = ls.filter((l) => !/^=== (RUN|PAUSE|CONT|NAME)\b/.test(l) && !/^\s*--- PASS:/.test(l) && l !== "PASS");
  return { name: "go-test", source: "codemcp-native", text: kept.join("\n").replace(/\n{3,}/g, "\n\n") };
};

/** One filter per run; the first that recognises the output wins. */
export const FILTERS: readonly Filter[] = [gitStatus, cargo, goTest, pytest, tsc, jsTests];
