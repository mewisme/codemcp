// A unified diff as rows for a gutter: old and new line numbers and the sign apart from the source. Inside a hunk the first
// character decides alone, for as many lines as the hunk says it has, so a removed `--count` reads `-` + `--count` and a removed
// `-- comment` is no file header. Everything else is kept whole. This only draws; the text a user copies or opens is the original.

export type DiffKind = "add" | "del" | "context" | "hunk" | "meta";

export interface DiffRow {
  kind: DiffKind;
  old?: number;
  new?: number;
  sign: "+" | "-" | "";
  /** The source without its sign column; the whole line for headers. White space is untouched. */
  text: string;
}

export interface DiffSummary {
  rows: DiffRow[];
  /** Paths after the change (before it for a deletion), in order. */
  files: string[];
  added: number;
  removed: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The path of a `---` or `+++` line, without the `a/` or `b/` prefix; undefined for `/dev/null`. */
function headerPath(line: string): string | undefined {
  const name = line.slice(4).split("\t", 1)[0]!.replace(/\r$/, "");
  return name === "/dev/null" ? undefined : name.replace(/^[ab]\//, "");
}

export function diffRows(text: string): DiffSummary {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const out: DiffSummary = { rows: [], files: [], added: 0, removed: 0 };
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;
  let before: string | undefined;
  for (const line of lines) {
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (inHunk) {
      const sign = line[0];
      if (sign === "+") {
        out.rows.push({ kind: "add", new: newNo++, sign: "+", text: line.slice(1) });
        newLeft--;
        out.added++;
        continue;
      }
      if (sign === "-") {
        out.rows.push({ kind: "del", old: oldNo++, sign: "-", text: line.slice(1) });
        oldLeft--;
        out.removed++;
        continue;
      }
      if (sign === " " || sign === undefined || sign === "\r") {
        out.rows.push({ kind: "context", old: oldNo++, new: newNo++, sign: "", text: line.slice(1) });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (sign !== "\\") oldLeft = newLeft = 0;
      out.rows.push({ kind: "meta", sign: "", text: line });
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[3]);
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
      out.rows.push({ kind: "hunk", sign: "", text: line });
      continue;
    }
    if (line.startsWith("--- ")) before = headerPath(line);
    else if (line.startsWith("+++ ")) {
      const path = headerPath(line) ?? before;
      if (path !== undefined) out.files.push(path);
    }
    // A change outside any hunk (a preview without headers) keeps its sign in the text and is coloured by it.
    const loose = line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : "meta";
    out.rows.push({ kind: loose, sign: "", text: line });
  }
  return out;
}
