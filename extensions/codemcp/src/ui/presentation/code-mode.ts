// What a Code Mode `execute` run is made of, and how a long string literal is shortened in its preview. Pure text work:
// nothing here evaluates the code, and anything the scanners are not sure of leaves the source exactly as it was.

export type CodeLanguage = "js" | "ts" | "py";

export interface CodeCell {
  code: string;
  language: CodeLanguage;
  runtime: "Bun" | "Python";
  session: string;
  /** False: a throw-away kernel. */
  persistent: boolean;
}

/**
 * The code of a recorded call, only when the record is a whole, well-formed `execute` run: the canonical tool name
 * (`execute` with action "call" is recorded as the tool it called), a known language and the code as a string. A cut or
 * withheld input does not parse, so no source is ever rebuilt from a part of it.
 */
export function codeCell(tool: string, input: string): CodeCell | undefined {
  if (tool !== "execute") return undefined;
  let v: unknown;
  try { v = JSON.parse(input); } catch { return undefined; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if ((o["action"] !== undefined && o["action"] !== "run") || "tool" in o || "args" in o) return undefined;
  const { code, language, sessionId, persistent } = o;
  if (typeof code !== "string" || code === "" || (language !== "js" && language !== "ts" && language !== "py")) return undefined;
  return { code, language, runtime: language === "py" ? "Python" : "Bun", session: typeof sessionId === "string" && sessionId !== "" ? sessionId : "default", persistent: persistent !== false };
}

/** Literals with more characters than this between their delimiters are shortened in the preview. */
export const FOLD_OVER = 100;
/** Characters of the literal kept at each end. */
const KEEP = 40;

/** A stretch of literal text: the content between delimiters (or between the substitutions of a template). */
interface Literal { start: number; end: number; raw: boolean; braces: boolean }

/** Thrown when the scanner cannot be sure where a literal ends. */
const UNSURE = Symbol("unsure");

const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
/** After these words a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else", "default", "yield", "await"]);

/** Where the string literals of JavaScript or TypeScript code are. */
function scanJs(code: string): Literal[] {
  const out: Literal[] = [];
  const n = code.length;

  const quoted = (i: number, q: string): number => {
    let j = i + 1;
    for (;;) {
      const c = code[j];
      if (c === undefined || c === "\n" || c === "\r") throw UNSURE;
      if (c === q) break;
      j += c === "\\" ? (code.startsWith("\r\n", j + 1) ? 3 : 2) : 1;
    }
    out.push({ start: i + 1, end: j, raw: false, braces: false });
    return j + 1;
  };

  const template = (i: number): number => {
    let j = i + 1;
    let start = j;
    for (;;) {
      const c = code[j];
      if (c === undefined) throw UNSURE;
      if (c === "`") break;
      if (c === "\\") j += 2;
      else if (c === "$" && code[j + 1] === "{") {
        out.push({ start, end: j, raw: false, braces: false });
        j = expression(j + 2, true) + 1;
        start = j;
      } else j += 1;
    }
    out.push({ start, end: j, raw: false, braces: false });
    return j + 1;
  };

  const regex = (i: number): number => {
    let inClass = false;
    for (let j = i + 1; j < n; j++) {
      const c = code[j]!;
      if (c === "\n" || c === "\r") break;
      if (c === "\\") j++;
      else if (inClass) inClass = c !== "]";
      else if (c === "[") inClass = true;
      else if (c === "/") return j + 1;
    }
    throw UNSURE;
  };

  /** Scans code until the end, or (inside `${`) until the closing brace; returns where it stopped. */
  function expression(from: number, inTemplate: boolean): number {
    let depth = 0;
    // What the last token was, which decides what a `/` means: a value divides, an operator starts a regex, and after
    // "closing" (`)`, `}`, a postfix `!`, the word `of`) it may be either.
    let last: "value" | "operator" | "closing" = "operator";
    let i = from;
    while (i < n) {
      const c = code[i]!;
      if (c === "/" && code[i + 1] === "/") {
        const nl = code.indexOf("\n", i);
        i = nl < 0 ? n : nl;
      } else if (c === "/" && code[i + 1] === "*") {
        const close = code.indexOf("*/", i + 2);
        if (close < 0) throw UNSURE;
        i = close + 2;
      } else if (c === "/") {
        if (last === "operator") { i = regex(i); last = "value"; continue; }
        if (last === "closing") {
          // `if (x) /re/.test(s)` or a division: a quote or a comment opener later on the line reads differently in each.
          const nl = code.indexOf("\n", i);
          if (/["'`]|\/[/*]/.test(code.slice(i + 1, nl < 0 ? n : nl))) throw UNSURE;
        }
        last = "operator";
        i++;
      } else if (c === "\"" || c === "'") { i = quoted(i, c); last = "value"; }
      else if (c === "`") { i = template(i); last = "value"; }
      else if (c === "<" && code[i + 1] === "/" && /[A-Za-z>]/.test(code[i + 2] ?? "")) throw UNSURE; // JSX
      else if (ID_START.test(c) || c === "#") {
        let j = i + 1;
        while (j < n && ID_PART.test(code[j]!)) j++;
        const word = code.slice(i, j);
        last = code[i - 1] === "." ? "value" : word === "of" ? "closing" : BEFORE_EXPRESSION.has(word) ? "operator" : "value";
        i = j;
      } else if (c >= "0" && c <= "9") { last = "value"; i++; }
      else if (c === "{") { depth++; last = "operator"; i++; }
      else if (c === "}") {
        if (depth === 0) {
          if (inTemplate) return i;
          throw UNSURE;
        }
        depth--;
        last = "closing";
        i++;
      } else if (c === ")") { last = "closing"; i++; }
      else if (c === "]") { last = "value"; i++; }
      else if ((c === "+" || c === "-") && code[i + 1] === c) i += 2; // `x++ / 2` and `++x`: the previous meaning stands
      else if (c === "!" && code[i + 1] !== "=" && last !== "operator") { last = "closing"; i++; } // TypeScript `x! / y`
      else {
        if (!/\s/.test(c)) last = "operator";
        i++;
      }
    }
    if (inTemplate || depth !== 0) throw UNSURE;
    return n;
  }

  expression(0, false);
  return out;
}

/** Where the string literals of Python code are (f-string substitutions are left alone). */
function scanPy(code: string): Literal[] {
  const out: Literal[] = [];
  const n = code.length;

  const literal = (i: number, prefix: string): number => {
    const q = code[i]!;
    const delimiter = code.startsWith(q.repeat(3), i) ? q.repeat(3) : q;
    const triple = delimiter.length === 3;
    const raw = /r/i.test(prefix);
    const formatted = /[ft]/i.test(prefix);
    let j = i + delimiter.length;
    let start = j;
    const chunk = (end: number): void => { out.push({ start, end, raw, braces: formatted }); };
    for (;;) {
      const c = code[j];
      if (c === undefined || (!triple && (c === "\n" || c === "\r"))) throw UNSURE;
      if (code.startsWith(delimiter, j)) break;
      // In an f-string a backslash does not escape a brace: `\{x}` still substitutes `x`.
      if (c === "\\") j += formatted && (code[j + 1] === "{" || code[j + 1] === "}") ? 1 : code.startsWith("\r\n", j + 1) ? 3 : 2;
      else if (formatted && (c === "{" || c === "}") && code[j + 1] === c) j += 2;
      else if (formatted && c === "{") {
        chunk(j);
        let depth = 1;
        for (j++; depth > 0; j++) {
          const e = code[j];
          if (e === undefined || e === "\"" || e === "'" || e === "#" || e === "\\" || (!triple && e === "\n")) throw UNSURE;
          if (e === "{") depth++;
          else if (e === "}") depth--;
        }
        start = j;
      } else j += 1;
    }
    chunk(j);
    return j + delimiter.length;
  };

  let i = 0;
  while (i < n) {
    const c = code[i]!;
    if (c === "#") {
      const nl = code.indexOf("\n", i);
      i = nl < 0 ? n : nl;
    } else if (c === "\"" || c === "'") i = literal(i, "");
    else if (ID_START.test(c) || (c >= "0" && c <= "9")) {
      let j = i + 1;
      while (j < n && ID_PART.test(code[j]!)) j++;
      const word = code.slice(i, j);
      i = (code[j] === "\"" || code[j] === "'") && /^(?:[rubft]|r[bft]|[bft]r)$/i.test(word) ? literal(j, word) : j;
    } else i++;
  }
  return out;
}

/** How many source characters the escape starting at `at` takes. */
function escapeLength(s: string, at: number, raw: boolean): number {
  const next = s[at + 1];
  if (next === undefined) return 1;
  if (!raw) {
    const m = /^\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|N\{[^}]*\}|[0-7]{1,3}|\r\n)/.exec(s.slice(at, at + 90));
    if (m) return m[0].length;
  }
  return 1 + String.fromCodePoint(s.codePointAt(at + 1)!).length;
}

/** The places a literal may be cut: never inside an escape, a `{{`, a surrogate pair or a grapheme. */
function cutPoints(text: string, l: Literal): number[] {
  const graphemes = new Set<number>();
  for (const g of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) graphemes.add(g.index);
  graphemes.add(text.length);
  const points: number[] = [];
  for (let i = 0; i <= text.length;) {
    if (graphemes.has(i)) points.push(i);
    if (i === text.length) break;
    if (text[i] === "\\") i += l.braces && (text[i + 1] === "{" || text[i + 1] === "}") ? 1 : escapeLength(text, i, l.raw);
    else if (l.braces && (text[i] === "{" || text[i] === "}") && text[i + 1] === text[i]) i += 2;
    else i += String.fromCodePoint(text.codePointAt(i)!).length;
  }
  return points;
}

const characters = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i += s.codePointAt(i)! > 0xffff ? 2 : 1) n++;
  return n;
};

/**
 * The preview of a cell: the middle of every string literal longer than `FOLD_OVER` characters is replaced by
 * `marker(hidden)`; delimiters, both ends and all the code around it stay. When the code cannot be scanned with
 * certainty it is returned unchanged. The result is for display only.
 */
export function foldLiterals(code: string, language: CodeLanguage, marker: (hidden: number) => string): { text: string; folded: number } {
  let literals: Literal[];
  try { literals = language === "py" ? scanPy(code) : scanJs(code); } catch (e) {
    // Very deeply nested templates exhaust the stack; that is uncertainty too.
    if (e === UNSURE || e instanceof RangeError) return { text: code, folded: 0 };
    throw e;
  }
  // A template's substitutions are scanned before the chunk that precedes them is closed: put the chunks in order.
  literals.sort((a, b) => a.start - b.start);
  let out = "";
  let copied = 0;
  let folded = 0;
  for (const l of literals) {
    if (l.end - l.start <= FOLD_OVER) continue;
    const text = code.slice(l.start, l.end);
    if (characters(text) <= FOLD_OVER) continue;
    const points = cutPoints(text, l);
    let head = 0;
    let tail = text.length;
    for (const p of points) { if (p > KEEP) break; head = p; }
    for (let k = points.length - 1; k >= 0 && points[k]! >= text.length - KEEP; k--) tail = points[k]!;
    if (tail <= head) continue;
    out += code.slice(copied, l.start + head) + marker(characters(text.slice(head, tail)));
    copied = l.start + tail;
    folded++;
  }
  return folded === 0 ? { text: code, folded: 0 } : { text: out + code.slice(copied), folded };
}
