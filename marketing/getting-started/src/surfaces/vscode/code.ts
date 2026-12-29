import type { ThemeName } from "../../lib/design";

type Kind = "comment" | "string" | "number" | "keyword" | "word" | "call" | "name" | "plain" | "head";
export type Token = [text: string, kind: Kind];
export type Language = "js" | "json" | "md" | "text";

/** Colours of VS Code's Modern themes, a little warmer. */
export const syntax: Record<ThemeName, Record<Kind, string>> = {
  light: { comment: "#4F7A4A", string: "#A3382A", number: "#2C7A52", keyword: "#97308F", word: "#2B53B8", call: "#7A5A12", name: "#1E3F7A", plain: "#33302B", head: "#7A3A1E" },
  dark: { comment: "#7FA874", string: "#DDA083", number: "#B5CEA8", keyword: "#CF94C6", word: "#7FAEDD", call: "#DEDCA6", name: "#A5D3EE", plain: "#D8D5CC", head: "#E2997C" },
};

const FLOW = new Set(["import", "export", "from", "return", "if", "else", "for", "of", "await", "async", "as", "try", "catch", "throw"]);
const WORDS = new Set(["const", "let", "function", "new", "true", "false", "null", "undefined", "type"]);
const PIECE = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\d+|[A-Za-z_$][\w$]*|\s+|./y;

/** JavaScript as far as the demo project uses it, with template literals nested in each other. */
function script(source: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let before = "";
  const template = () => {
    let text = "`";
    for (i++; i < source.length && source[i] !== "`"; i++) {
      if (source.startsWith("${", i)) {
        out.push([text, "string"], ["${", "word"]);
        i += 2;
        code("}");
        text = "";
        out.push(["}", "word"]);
      } else text += source[i];
    }
    out.push([`${text}\``, "string"]);
    i++;
  };
  const code = (end?: string) => {
    let depth = 0;
    while (i < source.length) {
      const c = source[i]!;
      if (c === end && depth === 0) return;
      if (c === "`") { template(); before = "`"; continue; }
      if (c === "/" && !/[/*]/.test(source[i + 1] ?? "") && /[(,=]/.test(before)) {
        const re = /\/(?:[^/\\\n]|\\.)+\/\w*/y;
        re.lastIndex = i;
        const m = re.exec(source);
        if (m) { out.push([m[0], "string"]); i += m[0].length; before = "/"; continue; }
      }
      PIECE.lastIndex = i;
      const piece = PIECE.exec(source)?.[0] ?? c;
      i += piece.length;
      if (piece === "{") depth++;
      if (piece === "}") depth--;
      const kind: Kind = /^\/[/*]/.test(piece) ? "comment" : /^["']/.test(piece) ? "string" : /^\d/.test(piece) ? "number" : !/^[A-Za-z_$]/.test(piece) ? "plain"
        : before === "." ? (source[i] === "(" ? "call" : "name") : FLOW.has(piece) ? "keyword" : WORDS.has(piece) ? "word" : source[i] === "(" ? "call" : "name";
      out.push([piece, kind]);
      if (piece.trim()) before = piece;
    }
  };
  code();
  return out;
}

function markdown(source: string): Token[] {
  return source.split(/(?<=\n)/).flatMap((line): Token[] => (line.startsWith("#") ? [[line, "head"]] : line.split(/(`[^`]*`)/).map((part): Token => [part, part.startsWith("`") ? "string" : "plain"])));
}

function json(source: string): Token[] {
  return [...source.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|\b(?:true|false|null)\b|\d+|[^"\w]+|\w+/g)].flatMap((m): Token[] => {
    if (m[1]) return [[m[0].slice(0, -m[1].length), "name"], [m[1], "plain"]];
    return [[m[0], m[0].startsWith('"') ? "string" : /^\d/.test(m[0]) ? "number" : /^[tfn]/.test(m[0]) ? "word" : "plain"]];
  });
}

/** The lines of a text with their colours. */
export function highlight(source: string, language: Language): Token[][] {
  const tokens: Token[] = language === "js" ? script(source) : language === "md" ? markdown(source) : language === "json" ? json(source) : [[source, "plain"]];
  const lines: Token[][] = [[]];
  for (const [text, kind] of tokens) {
    text.split("\n").forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) lines.at(-1)!.push([part, kind]);
    });
  }
  return lines;
}

export const languageOf = (path: string): Language => (path.endsWith(".js") ? "js" : path.endsWith(".json") ? "json" : path.endsWith(".md") ? "md" : "text");

export interface DiffRow { kind: "same" | "added" | "removed"; before?: number; after?: number }
/** The rows of a line-by-line comparison; numbers start at 1. */
export function compare(before: string[], after: string[]): DiffRow[] {
  const n = before.length, m = after.length;
  const common = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) common[i]![j] = before[i] === after[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const rows: DiffRow[] = [];
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && before[i] === after[j]) rows.push({ kind: "same", before: ++i, after: ++j });
    else if (i < n && (j === m || common[i + 1]![j]! >= common[i]![j + 1]!)) rows.push({ kind: "removed", before: ++i });
    else rows.push({ kind: "added", after: ++j });
  }
  return rows;
}

/** The text after the edits of an `edit_file` call. Each old text must stand there exactly once. */
export function applyEdits(text: string, edits: readonly { oldText: string; newText: string }[]): string {
  return edits.reduce((t, { oldText, newText }) => {
    if (t.split(oldText).length !== 2) throw new Error(`not exactly once: ${oldText}`);
    return t.replace(oldText, () => newText);
  }, text);
}
