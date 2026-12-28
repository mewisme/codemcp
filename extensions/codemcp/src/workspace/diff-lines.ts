/** One file of a unified diff, with the lines it adds. */
export interface DiffLines {
  /** Path after the change (before it for a deletion). */
  path: string;
  /** Path before the change, for a rename or a copy. */
  oldPath: string | null;
  status: "added" | "deleted" | "modified";
  binary: boolean;
  /** Per hunk: new-file line number to text, without the line terminator (LF or CRLF). */
  hunks: Map<number, string>[];
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
const QUOTED = /^"((?:[^"\\]|\\.)*)"/;

/** Undoes Git's C quoting of a name: octal escapes are the bytes of its UTF-8 form. */
function unquote(inner: string): string {
  const bytes: number[] = [];
  const re = /\\([0-7]{1,3})|\\(.)|([^\\]+)/gsu;
  for (const m of inner.matchAll(re)) {
    if (m[1] !== undefined) bytes.push(parseInt(m[1], 8) & 0xff);
    else if (m[2] !== undefined) bytes.push(ESCAPES[m[2]] ?? m[2].charCodeAt(0));
    else for (const b of new TextEncoder().encode(m[3])) bytes.push(b);
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

/** The name on a header line. Git ends an unquoted name that holds a space with a tab, and other tools put a time after one. */
function nameOf(s: string): string {
  const q = QUOTED.exec(s);
  return q ? unquote(q[1]!) : s.split("\t", 1)[0]!;
}

/** Drops the first component (`a/`, `b/` or the user's own prefix), as `git apply` does. */
const unprefixed = (name: string): string => name.slice(name.indexOf("/") + 1);

/** The name in `diff --git a/x b/x`. Both halves name the same file, or `rename`/`copy` lines follow with the real names. */
function gitHeaderName(rest: string): string {
  const q = QUOTED.exec(rest);
  if (q) return unprefixed(unquote(q[1]!));
  return unprefixed(rest.slice((rest.length + 1) / 2));
}

/**
 * Reads the output of `git diff` or `git show` (or a patch in that form): the files, and the text and new line number of every
 * added line. Names are read as Git writes them (quoted, with spaces, with any prefix), and the combined form a merge
 * commit is shown in is understood too.
 */
export function readDiff(diff: string): DiffLines[] {
  const files: DiffLines[] = [];
  let file: DiffLines | undefined;
  let hunk: Map<number, string> | undefined;
  let next = 0;
  /** Columns before the text of a hunk line: one per parent. */
  let columns = 1;
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const start = /^diff --(git|cc|combined) (.*)$/.exec(line);
    if (start) {
      file = { path: start[1] === "git" ? gitHeaderName(start[2]!) : nameOf(start[2]!), oldPath: null, status: "modified", binary: false, hunks: [] };
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file) continue;
    const at = /^(@@+) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? \1/.exec(line);
    if (at) {
      columns = at[1]!.length - 1;
      next = Number(at[2]);
      hunk = new Map();
      file.hunks.push(hunk);
    } else if (hunk) {
      const marks = line.slice(0, columns);
      if (marks.startsWith("\\") || marks.includes("-")) continue; // no newline at the end of the file, or a removed line
      if (marks.includes("+")) hunk.set(next, line.slice(columns));
      next++;
    } else if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) file.binary = true;
    else if (/^(rename|copy) from /.test(line)) file.oldPath = nameOf(line.slice(line.indexOf(" from ") + 6));
    else if (/^(rename|copy) to /.test(line)) file.path = nameOf(line.slice(line.indexOf(" to ") + 4));
    else if (line.startsWith("+++ ") || (line.startsWith("--- ") && file.status === "deleted")) {
      const name = nameOf(line.slice(4));
      if (name !== "/dev/null") file.path = unprefixed(name);
    }
  }
  return files;
}

/** Splits text into lines without their terminators; a final terminator does not start another line. */
export function textLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
