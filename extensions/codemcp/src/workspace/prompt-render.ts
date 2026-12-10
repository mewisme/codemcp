/**
 * The template language of dynamic help guides: the same tiny language as `crates/prompts/src/render.rs` (the two are
 * held together by the shared golden cases in `crates/prompts/tests/render-cases.json`).
 *
 * `{{ name }}` prints a text, `{% if name %}` / `{% if not name %}` / `{% else %}` / `{% endif %}`, `{% for x in list %}` over
 * a list of strings, and `{% raw %}...{% endraw %}`. Nothing else: no expressions, filters, includes or property access. A value
 * is never parsed, so a fact cannot inject template syntax.
 */

export type RenderVar = string | boolean | readonly string[];
export type RenderVars = Readonly<Record<string, RenderVar>>;

export type RenderErrorKind = "Invalid" | "UnknownVariable" | "WrongType" | "TooLarge";

export class PromptRenderError extends Error {
  constructor(
    readonly kind: RenderErrorKind,
    detail: string,
  ) {
    super(`${kind}: ${detail}`);
    this.name = "PromptRenderError";
  }
}

export const MAX_TEMPLATE_BYTES = 32 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_ITERATIONS = 512;
const MAX_DEPTH = 8;

type Node = { t: "text"; s: string } | { t: "var"; n: string } | { t: "if"; n: string; negate: boolean; then: Node[]; otherwise: Node[] } | { t: "for"; v: string; l: string; body: Node[] };

type Tok = { k: "text" | "print" | "tag"; s: string };

const isName = (s: string): boolean => /^[A-Za-z][A-Za-z0-9_]*$/.test(s);
const invalid = (m: string): PromptRenderError => new PromptRenderError("Invalid", m);

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let rest = src;
  let raw = false;
  while (rest.length > 0) {
    if (raw) {
      const end = "{% endraw %}";
      const i = rest.indexOf(end);
      if (i < 0) throw invalid("raw block is not closed");
      if (i > 0) toks.push({ k: "text", s: rest.slice(0, i) });
      rest = rest.slice(i + end.length);
      raw = false;
      continue;
    }
    const a = rest.indexOf("{{");
    const b = rest.indexOf("{%");
    const i = a < 0 ? b : b < 0 ? a : Math.min(a, b);
    if (i < 0) {
      toks.push({ k: "text", s: rest });
      break;
    }
    if (i > 0) toks.push({ k: "text", s: rest.slice(0, i) });
    const print = rest.startsWith("{{", i);
    const close = print ? "}}" : "%}";
    const after = rest.slice(i + 2);
    const j = after.indexOf(close);
    if (j < 0) throw invalid(`unclosed ${rest.slice(i, i + 2)}`);
    const inner = after.slice(0, j).trim();
    if (inner.includes("\n")) throw invalid("a tag cannot span lines");
    if (print) toks.push({ k: "print", s: inner });
    else if (inner === "raw") raw = true;
    else toks.push({ k: "tag", s: inner });
    rest = after.slice(j + 2);
  }
  return toks;
}

type End = "eof" | "else" | "endif" | "endfor";

function parseBlock(toks: Tok[], pos: { i: number }, depth: number): { nodes: Node[]; end: End } {
  if (depth > MAX_DEPTH) throw invalid("blocks are nested too deeply");
  const nodes: Node[] = [];
  while (pos.i < toks.length) {
    const t = toks[pos.i++]!;
    if (t.k === "text") nodes.push({ t: "text", s: t.s });
    else if (t.k === "print") {
      if (!isName(t.s)) throw invalid(`only a plain variable name may be printed, got ${JSON.stringify(t.s)}`);
      nodes.push({ t: "var", n: t.s });
    } else {
      const w = t.s.split(/\s+/).filter((x) => x.length > 0);
      if (w.length === 1 && w[0] === "else") return { nodes, end: "else" };
      if (w.length === 1 && w[0] === "endif") return { nodes, end: "endif" };
      if (w.length === 1 && w[0] === "endfor") return { nodes, end: "endfor" };
      const ifName = w[0] === "if" && w.length === 2 ? w[1] : w[0] === "if" && w[1] === "not" && w.length === 3 ? w[2] : undefined;
      if (ifName !== undefined && isName(ifName)) {
        const negate = w.length === 3;
        const then = parseBlock(toks, pos, depth + 1);
        let otherwise: Node[] = [];
        if (then.end === "else") {
          const o = parseBlock(toks, pos, depth + 1);
          if (o.end !== "endif") throw invalid("if is not closed by endif");
          otherwise = o.nodes;
        } else if (then.end !== "endif") throw invalid("if is not closed by endif");
        nodes.push({ t: "if", n: ifName, negate, then: then.nodes, otherwise });
      } else if (w.length === 4 && w[0] === "for" && w[2] === "in" && isName(w[1]!) && isName(w[3]!)) {
        const body = parseBlock(toks, pos, depth + 1);
        if (body.end !== "endfor") throw invalid("for is not closed by endfor");
        nodes.push({ t: "for", v: w[1]!, l: w[3]!, body: body.nodes });
      } else throw invalid(`unsupported tag ${JSON.stringify(t.s)}`);
    }
  }
  return { nodes, end: "eof" };
}

export function parseTemplate(src: string): Node[] {
  if (Buffer.byteLength(src) > MAX_TEMPLATE_BYTES) throw new PromptRenderError("TooLarge", "template");
  const r = parseBlock(tokenize(src), { i: 0 }, 0);
  if (r.end !== "eof") throw invalid("unexpected else, endif or endfor");
  return r.nodes;
}

const truthy = (v: RenderVar): boolean => (typeof v === "boolean" ? v : typeof v === "string" ? v.length > 0 : v.length > 0);

/** Parses and renders. Deterministic and side-effect free. */
export function renderTemplate(src: string, vars: RenderVars): string {
  const nodes = parseTemplate(src);
  let out = "";
  let outBytes = 0;
  let iterations = 0;
  const loops: [string, string][] = [];
  const push = (s: string): void => {
    outBytes += Buffer.byteLength(s);
    if (outBytes > MAX_OUTPUT_BYTES) throw new PromptRenderError("TooLarge", "output");
    out += s;
  };
  const lookup = (n: string): string | undefined => {
    for (let k = loops.length - 1; k >= 0; k--) if (loops[k]![0] === n) return loops[k]![1];
    return undefined;
  };
  const run = (list: Node[]): void => {
    for (const node of list) {
      if (node.t === "text") push(node.s);
      else if (node.t === "var") {
        const l = lookup(node.n);
        if (l !== undefined) {
          push(l);
          continue;
        }
        const v = vars[node.n];
        if (v === undefined) throw new PromptRenderError("UnknownVariable", node.n);
        if (typeof v !== "string") throw new PromptRenderError("WrongType", node.n);
        push(v);
      } else if (node.t === "if") {
        const l = lookup(node.n);
        let value: boolean;
        if (l !== undefined) value = l.length > 0;
        else {
          const v = vars[node.n];
          if (v === undefined) throw new PromptRenderError("UnknownVariable", node.n);
          value = truthy(v);
        }
        run(value !== node.negate ? node.then : node.otherwise);
      } else {
        const v = vars[node.l];
        if (v === undefined) throw new PromptRenderError("UnknownVariable", node.l);
        if (typeof v === "string" || typeof v === "boolean") throw new PromptRenderError("WrongType", node.l);
        for (const item of v) {
          if (++iterations > MAX_ITERATIONS) throw new PromptRenderError("TooLarge", "iterations");
          loops.push([node.v, item]);
          try {
            run(node.body);
          } finally {
            loops.pop();
          }
        }
      }
    }
  };
  run(nodes);
  return out;
}
