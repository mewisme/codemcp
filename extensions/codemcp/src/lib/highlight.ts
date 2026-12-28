// A small, linear tokenizer for the code viewer: it only splits text into (class, text) pieces, so nothing it reads can
// become markup. Anything it does not understand stays plain text, and the pieces always join back to the input.

export type TokenClass = "comment" | "string" | "number" | "keyword" | "name" | "call";
export interface Token { c?: TokenClass; s: string }
export type Language = "javascript" | "typescript" | "python" | "shell" | "json" | "text";

/** Above this the text is drawn plain: highlighting must never make a large payload slow. */
export const HIGHLIGHT_LIMIT = 100_000;

const JS = "await|async|break|case|catch|class|const|continue|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|instanceof|interface|let|new|null|of|return|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|yield";
const PY = "and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|True|try|while|with|yield";
const SH = "case|do|done|elif|else|esac|fi|for|function|if|in|then|until|while|export|local|return";

const NUMBER = String.raw`(?<number>\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)`;
// A string that never ends is still one token, to the end of its line (a template string: of the text), and an escape outside a
// string is plain text. Otherwise every quote of a long line would be tried as a start and read the rest of the line again.
const STRING = String.raw`(?<plain>\\[^\n])|(?<string>"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|\`(?:[^\`\\]|\\[\s\S])*\`?)`;
const CALL = String.raw`(?<call>(?<![\w$])[A-Za-z_$][\w$]*(?=\())`;

const GRAMMAR: Record<Exclude<Language, "text">, string> = {
  javascript: String.raw`(?<comment>\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|${STRING}|(?<keyword>\b(?:${JS})\b)|${NUMBER}|${CALL}`,
  typescript: String.raw`(?<comment>\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|${STRING}|(?<keyword>\b(?:${JS})\b)|${NUMBER}|${CALL}`,
  python: String.raw`(?<comment>#[^\n]*)|(?<triple>"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$))|${STRING}|(?<keyword>\b(?:${PY})\b)|${NUMBER}|${CALL}`,
  shell: String.raw`(?<comment>(?<![\w$])#[^\n]*)|${STRING}|(?<keyword>\b(?:${SH})\b)|${NUMBER}`,
  json: String.raw`(?<name>"(?:[^"\\\n]|\\.)*"(?=\s*:))|${STRING}|(?<keyword>\b(?:true|false|null)\b)|${NUMBER}`,
};

/** The language a host text names ("Run JavaScript", "runtime: bun"), or plain text. */
export function languageOf(hint: string): Language {
  if (/\b(typescript|ts)\b/i.test(hint)) return "typescript";
  if (/\b(javascript|bun|node|js)\b/i.test(hint)) return "javascript";
  if (/\b(python|py)\b/i.test(hint)) return "python";
  if (/\b(shell|bash|sh|command|powershell)\b/i.test(hint)) return "shell";
  if (/\bjson\b/i.test(hint)) return "json";
  return "text";
}

/** Text that is a JSON object or array, judged by its shape only. */
export const looksLikeJson = (text: string): boolean => /^\s*[[{]/.test(text) && /[\]}]\s*$/.test(text);

export function tokenize(text: string, language: Language): Token[] {
  if (language === "text" || text.length > HIGHLIGHT_LIMIT) return [{ s: text }];
  const out: Token[] = [];
  let at = 0;
  for (const m of text.matchAll(new RegExp(GRAMMAR[language], "g"))) {
    const found = Object.entries(m.groups!).find(([, v]) => v !== undefined);
    if (!found || found[0] === "plain") continue;
    if (m.index > at) out.push({ s: text.slice(at, m.index) });
    out.push({ c: (found[0] === "triple" ? "string" : found[0]) as TokenClass, s: m[0] });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ s: text.slice(at) });
  return out;
}

/** Tokens cut at newlines: one array per line, so lines can be numbered. */
export function lines(tokens: readonly Token[]): Token[][] {
  const out: Token[][] = [[]];
  for (const token of tokens) {
    const parts = token.s.split("\n");
    parts.forEach((s, i) => {
      if (i > 0) out.push([]);
      if (s !== "") out[out.length - 1]!.push(token.c ? { c: token.c, s } : { s });
    });
  }
  return out;
}
