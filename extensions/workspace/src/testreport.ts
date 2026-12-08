/** Test results read from a report file the test command wrote. Terminal output is never parsed for results. */
export type CaseStatus = "passed" | "failed" | "skipped" | "error";

export interface TestCase {
  name: string;
  classname?: string | undefined;
  file?: string | undefined;
  status: CaseStatus;
  durationMs?: number | undefined;
  message?: string | undefined;
}

export interface ParsedReport {
  format: "junit" | "tap";
  cases: TestCase[];
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
  /** More cases existed than were kept. */
  truncated: boolean;
}

export const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const MAX_CASES = 5000;
const MAX_MESSAGE = 1000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e.startsWith("#")) {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

const attr = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  const v = m?.[1] ?? m?.[2];
  return v === undefined ? undefined : unescapeXml(v);
};

const clip = (s: string): string => (s.length > MAX_MESSAGE ? s.slice(0, MAX_MESSAGE) + "…" : s);

function tally(format: ParsedReport["format"], cases: TestCase[], truncated: boolean): ParsedReport {
  const n = (s: CaseStatus): number => cases.filter((c) => c.status === s).length;
  return { format, cases, passed: n("passed"), failed: n("failed"), skipped: n("skipped"), errored: n("error"), truncated };
}

/** JUnit XML (`<testcase>` with optional `<failure>`, `<error>`, `<skipped>` children). */
export function parseJUnit(xml: string): ParsedReport | undefined {
  if (!/<testsuites?\b/.test(xml)) return undefined;
  const cases: TestCase[] = [];
  let truncated = false;
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m !== null; m = re.exec(xml)) {
    if (cases.length >= MAX_CASES) {
      truncated = true;
      break;
    }
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const time = attr(attrs, "time");
    const bad = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const status: CaseStatus = bad ? (bad[1] === "error" ? "error" : "failed") : /<skipped\b/.test(body) ? "skipped" : "passed";
    const message = bad ? attr(bad[2] ?? "", "message") ?? unescapeXml((bad[3] ?? "").trim().split("\n")[0] ?? "") : undefined;
    cases.push({ name: attr(attrs, "name") ?? "(unnamed)", classname: attr(attrs, "classname"), file: attr(attrs, "file"), status, durationMs: time !== undefined && Number.isFinite(Number(time)) ? Math.round(Number(time) * 1000) : undefined, message: message === undefined ? undefined : clip(message) });
  }
  return tally("junit", cases, truncated);
}

/** TAP (`ok N - name`, `not ok N - name`, `# SKIP`); comment lines after a failure become its message. */
export function parseTap(text: string): ParsedReport | undefined {
  const lines = text.split(/\r?\n/);
  if (!lines.some((l) => /^TAP version \d+/.test(l) || /^(not )?ok\b/.test(l))) return undefined;
  const cases: TestCase[] = [];
  let truncated = false;
  let last: TestCase | undefined;
  for (const line of lines) {
    const m = /^(not )?ok\b\s*\d*\s*-?\s*(.*)$/.exec(line);
    if (m) {
      if (cases.length >= MAX_CASES) {
        truncated = true;
        break;
      }
      const skip = /#\s*(skip|todo)\b/i.test(m[2] ?? "");
      last = { name: (m[2] ?? "").replace(/\s+#\s*(skip|todo).*$/i, "").trim() || "(unnamed)", status: skip ? "skipped" : m[1] ? "failed" : "passed" };
      cases.push(last);
    } else if (last?.status === "failed" && /^\s*#/.test(line) && last.message === undefined) {
      last.message = clip(line.replace(/^\s*#\s*/, ""));
    }
  }
  return tally("tap", cases, truncated);
}

export function parseReport(format: "junit" | "tap", text: string): ParsedReport | undefined {
  return format === "junit" ? parseJUnit(text) : parseTap(text);
}
