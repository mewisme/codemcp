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
  /** The kept cases, in the order of the report. */
  cases: TestCase[];
  /** The counts cover every case of the report, also those that were not kept. */
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
  /** More cases existed than were kept. */
  truncated: boolean;
}

export const MAX_REPORT_BYTES = 8 * 1024 * 1024;
/** How many cases that did not fail are kept, and how many that did: each has its own limit, so passing cases never displace a failure. */
export const MAX_CASES = 5000;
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

const clip = (s: string): string => (s.length > MAX_MESSAGE ? s.slice(0, MAX_MESSAGE) + "…" : s);

/** Counts every case and keeps the failed ones apart from the rest, each up to {@link MAX_CASES}. */
class Tally {
  private readonly cases: TestCase[] = [];
  private readonly counts: Record<CaseStatus, number> = { passed: 0, failed: 0, skipped: 0, error: 0 };

  add(c: TestCase): void {
    this.counts[c.status]++;
    const n = this.counts;
    const alike = c.status === "failed" || c.status === "error" ? n.failed + n.error : n.passed + n.skipped;
    if (alike <= MAX_CASES) this.cases.push(c);
  }

  report(format: ParsedReport["format"]): ParsedReport {
    const { passed, failed, skipped, error } = this.counts;
    const total = passed + failed + skipped + error;
    return { format, cases: this.cases, total, passed, failed, skipped, errored: error, truncated: total > this.cases.length };
  }
}

interface Tag {
  name: string;
  kind: "open" | "close" | "empty";
  /** What stands between the name and the end of the tag. */
  attrs: string;
  start: number;
  end: number;
}

/**
 * The element tags of an XML text in order. A `>` inside a quoted attribute does not end a tag, and nothing inside a CDATA section, a
 * comment or a processing instruction is one. A text that ends inside one of these ends the list.
 */
function* tagsOf(xml: string): Generator<Tag> {
  const past = (mark: string, from: number): number => {
    const i = xml.indexOf(mark, from);
    return i < 0 ? xml.length : i + mark.length;
  };
  for (let at = xml.indexOf("<"); at >= 0; at = xml.indexOf("<", at)) {
    if (xml.startsWith("<!--", at)) at = past("-->", at + 4);
    else if (xml.startsWith("<![CDATA[", at)) at = past("]]>", at + 9);
    else if (xml.startsWith("<?", at)) at = past("?>", at + 2);
    else {
      const start = at;
      let quote = "";
      for (at++; at < xml.length; at++) {
        const ch = xml.charAt(at);
        if (quote !== "") quote = ch === quote ? "" : quote;
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
      }
      if (at >= xml.length) return;
      const close = xml.charAt(start + 1) === "/";
      const empty = !close && xml.charAt(at - 1) === "/";
      const inner = xml.slice(start + (close ? 2 : 1), empty ? at - 1 : at);
      const name = /^[^\s/]*/.exec(inner)?.[0] ?? "";
      at++;
      yield { name, kind: close ? "close" : empty ? "empty" : "open", attrs: inner.slice(name.length), start, end: at };
    }
  }
}

function attributesOf(attrs: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /\s*([^\s="']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  for (let m = re.exec(attrs); m !== null; m = re.exec(attrs)) out.set(m[1] ?? "", unescapeXml(m[2] ?? m[3] ?? ""));
  return out;
}

/** The character data of an element's content: CDATA as it is, comments left out. */
const textOf = (xml: string): string =>
  xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|[^<]+/g, (m, cdata: string | undefined) => cdata ?? (m.startsWith("<!--") ? "" : unescapeXml(m)));

/** JUnit XML (`<testcase>` with optional `<failure>`, `<error>`, `<skipped>` children). */
export function parseJUnit(xml: string): ParsedReport | undefined {
  const tally = new Tally();
  let suite = false;
  let current: { attrs: string; skipped: boolean; bad: { tag: Tag; body: string } | undefined } | undefined;
  /** The failure or error of the current case whose content is being passed over. */
  let inside: Tag | undefined;
  const finish = (): void => {
    if (current === undefined) return;
    const attrs = attributesOf(current.attrs);
    const time = attrs.get("time");
    const { bad } = current;
    const status: CaseStatus = bad ? (bad.tag.name === "error" ? "error" : "failed") : current.skipped ? "skipped" : "passed";
    const message = bad ? attributesOf(bad.tag.attrs).get("message") ?? textOf(bad.body).trim().split("\n")[0]?.trimEnd() ?? "" : undefined;
    tally.add({ name: attrs.get("name") ?? "(unnamed)", classname: attrs.get("classname"), file: attrs.get("file"), status, durationMs: time !== undefined && Number.isFinite(Number(time)) ? Math.round(Number(time) * 1000) : undefined, message: message === undefined ? undefined : clip(message) });
    current = undefined;
    inside = undefined;
  };
  for (const tag of tagsOf(xml)) {
    if (tag.name === "testsuite" || tag.name === "testsuites") suite = true;
    else if (tag.name === "testcase") {
      if (tag.kind === "close") {
        if (inside && current?.bad) current.bad.body = xml.slice(inside.end, tag.start);
        finish();
      } else if (current === undefined) {
        current = { attrs: tag.attrs, skipped: false, bad: undefined };
        if (tag.kind === "empty") finish();
      }
    } else if (current === undefined) continue;
    else if (inside) {
      if (tag.kind !== "close" || tag.name !== inside.name) continue;
      if (current.bad) current.bad.body = xml.slice(inside.end, tag.start);
      inside = undefined;
    } else if (tag.name === "skipped") current.skipped = true;
    else if ((tag.name === "failure" || tag.name === "error") && tag.kind !== "close" && current.bad === undefined) {
      current.bad = { tag, body: "" };
      if (tag.kind === "open") inside = tag;
    }
  }
  return suite ? tally.report("junit") : undefined;
}

/** TAP (`ok N - name`, `not ok N - name`, `# SKIP`); comment lines after a failure become its message. */
export function parseTap(text: string): ParsedReport | undefined {
  const lines = text.split(/\r?\n/);
  if (!lines.some((l) => /^TAP version \d+/.test(l) || /^(not )?ok\b/.test(l))) return undefined;
  const tally = new Tally();
  let last: TestCase | undefined;
  for (const line of lines) {
    const m = /^(not )?ok\b\s*\d*\s*-?\s*(.*)$/.exec(line);
    if (m) {
      const skip = /#\s*(skip|todo)\b/i.test(m[2] ?? "");
      last = { name: (m[2] ?? "").replace(/\s+#\s*(skip|todo).*$/i, "").trim() || "(unnamed)", status: skip ? "skipped" : m[1] ? "failed" : "passed" };
      tally.add(last);
    } else if (last?.status === "failed" && /^\s*#/.test(line) && last.message === undefined) {
      last.message = clip(line.replace(/^\s*#\s*/, ""));
    }
  }
  return tally.report("tap");
}

export function parseReport(format: "junit" | "tap", text: string): ParsedReport | undefined {
  return format === "junit" ? parseJUnit(text) : parseTap(text);
}
