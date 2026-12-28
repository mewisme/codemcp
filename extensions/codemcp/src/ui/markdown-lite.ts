// A deliberately small Markdown reader for the plan review page's preview. It produces a tree of plain data (blocks and inline
// runs) that the page turns into React elements, so no text ever becomes markup: raw HTML is shown as the characters it is, a
// link is shown as its text followed by its address (never an anchor, never navigated), and an image is shown as its alt text.
// The exact source is always shown beside the preview; this is only a convenience for reading.

export type Inline = { kind: "text"; text: string } | { kind: "code"; text: string } | { kind: "strong"; children: Inline[] } | { kind: "em"; children: Inline[] };

export type MdBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inline: Inline[] }
  | { kind: "paragraph"; inline: Inline[] }
  | { kind: "code"; lang: string; text: string }
  | { kind: "list"; ordered: boolean; items: Inline[][] }
  | { kind: "quote"; inline: Inline[] }
  | { kind: "rule" };

/** Source longer than this many lines is cut (the page says so); the exact source below the preview is never cut. */
export const MAX_PREVIEW_LINES = 3000;

// The page parses on its own thread, so every pattern and scan here must stay linear in the length of a line.
const FENCE = /^ {0,3}(?:(`{3,})([^`]*)|(~{3,})(.*))$/s;
const HEADING = /^ {0,3}(#{1,6})\s(.*)$/s;
const BULLET = /^ {0,3}[-*+]\s+(.*)$/s;
const ORDERED = /^ {0,3}\d{1,9}[.)]\s+(.*)$/s;
const QUOTE = /^ {0,3}>\s?(.*)$/s;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;

/** The text of a heading without its closing `#` run, which only counts after a space (so `C#` keeps its sign). */
function headingText(rest: string): string {
  const text = rest.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  return end === 0 || /\s/.test(text[end - 1]!) ? text.slice(0, end).trimEnd() : text;
}

/**
 * Inline runs of one line of text: `code`, **strong**, *em* / _em_, links and images flattened to text. Unclosed markers and
 * underscores inside a word (`my_file_name`) stay as text.
 */
export function parseInline(source: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = (): void => { if (text !== "") { out.push({ kind: "text", text }); text = ""; } };
  // Same length as `source`, without the underscores that stand inside a word: emphasis is looked for here only.
  const marks = source.replace(/(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu, (run) => "\0".repeat(run.length));
  // A marker that was not found from here on is not there further on either: each missing one costs one scan of the text.
  const missing = new Set<string>();
  const find = (where: string, marker: string, from: number): number => {
    if (missing.has(marker)) return -1;
    const at = where.indexOf(marker, from);
    if (at < 0) missing.add(marker);
    return at;
  };
  let target = 0; // where the next `](` is, once looked for; valid while it is not behind the current position
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    const mark = marks[i]!;
    if (c === "`") {
      const end = find(source, "`", i + 1);
      if (end > i + 1) { flush(); out.push({ kind: "code", text: source.slice(i + 1, end) }); i = end + 1; continue; }
    } else if ((mark === "*" || mark === "_") && marks[i + 1] === mark && depth < 4) {
      const end = find(marks, mark + mark, i + 2);
      if (end > i + 2) { flush(); out.push({ kind: "strong", children: parseInline(source.slice(i + 2, end), depth + 1) }); i = end + 2; continue; }
    } else if ((mark === "*" || mark === "_") && depth < 4 && source[i + 1] !== " ") {
      const end = find(marks, mark, i + 1);
      if (end > i + 1 && source[end - 1] !== " ") { flush(); out.push({ kind: "em", children: parseInline(source.slice(i + 1, end), depth + 1) }); i = end + 1; continue; }
    } else if (c === "[" || (c === "!" && source[i + 1] === "[")) {
      const image = c === "!";
      const open = image ? i + 1 : i;
      if (target >= 0 && target <= open) target = source.indexOf("](", open);
      const mid = target;
      const close = mid > open ? find(source, ")", mid + 2) : -1;
      if (mid > open && close > mid) {
        const label = source.slice(open + 1, mid);
        const address = source.slice(mid + 2, close).trim();
        text += image ? label : address === "" || address === label ? label : `${label} (${address})`;
        i = close + 1;
        continue;
      }
    }
    text += c;
    i += 1;
  }
  flush();
  return out;
}

/** Splits Markdown into blocks. Never throws; anything it does not recognise is a paragraph. */
export function parseMarkdown(source: string): { blocks: MdBlock[]; cut: boolean } {
  const all = source.replace(/\r\n?/g, "\n").split("\n");
  const cut = all.length > MAX_PREVIEW_LINES;
  const lines = cut ? all.slice(0, MAX_PREVIEW_LINES) : all;
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  const endPara = (): void => { if (para.length > 0) { blocks.push({ kind: "paragraph", inline: parseInline(para.join(" ")) }); para = []; } };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      endPara();
      const mark = (fence[1] ?? fence[3])!;
      const info = (fence[2] ?? fence[4] ?? "").trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i]!.trim().startsWith(mark) && lines[i]!.trim().replace(/[`~]/g, "") === "")) { body.push(lines[i]!); i += 1; }
      blocks.push({ kind: "code", lang: info.split(/\s/, 1)[0] ?? "", text: body.join("\n") });
      continue;
    }
    if (line.trim() === "") { endPara(); continue; }
    const heading = HEADING.exec(line);
    if (heading) { endPara(); blocks.push({ kind: "heading", level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6, inline: parseInline(headingText(heading[2] ?? "")) }); continue; }
    if (RULE.test(line)) { endPara(); blocks.push({ kind: "rule" }); continue; }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      endPara();
      const isOrdered = ordered !== null;
      const items: Inline[][] = [];
      let j = i;
      for (; j < lines.length; j += 1) {
        const m = (isOrdered ? ORDERED : BULLET).exec(lines[j]!);
        if (m) items.push(parseInline(m[1] ?? ""));
        else if (/^\s{2,}\S/.test(lines[j]!) && items.length > 0) items[items.length - 1] = [...items[items.length - 1]!, { kind: "text", text: ` ${lines[j]!.trim()}` }];
        else break;
      }
      blocks.push({ kind: "list", ordered: isOrdered, items });
      i = j - 1;
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      endPara();
      const parts: string[] = [];
      let j = i;
      for (; j < lines.length; j += 1) { const m = QUOTE.exec(lines[j]!); if (!m) break; parts.push(m[1] ?? ""); }
      blocks.push({ kind: "quote", inline: parseInline(parts.join(" ")) });
      i = j - 1;
      continue;
    }
    para.push(line.trim());
  }
  endPara();
  return { blocks, cut };
}
