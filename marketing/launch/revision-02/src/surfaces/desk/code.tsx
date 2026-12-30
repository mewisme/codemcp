import type { ReactNode } from "react";
import { syntax } from "./theme.ts";

const KEYWORDS = new Set(["import", "type", "from", "const", "let", "export", "async", "function", "for", "try", "catch", "return", "await", "if", "throw"]);
const TOKEN = /`[^`]*`|"[^"]*"|\d+|[A-Za-z_$][\w$]*|\s+|[^\w\s]/g;

function shade(token: string, rest: string): string {
  if (token.startsWith('"')) return syntax.string;
  if (/^\d/.test(token)) return syntax.number;
  if (!/^[A-Za-z_$]/.test(token)) return syntax.punctuation;
  if (KEYWORDS.has(token)) return syntax.keyword;
  if (/^[A-Z][A-Z_]+$/.test(token)) return syntax.number;
  if (/^[A-Z]/.test(token)) return syntax.type;
  return rest.startsWith("(") ? syntax.call : syntax.plain;
}

function paint(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const token = m[0];
    if (token.startsWith("`")) {
      // The inside of ${...} is code again.
      token.split(/(\$\{[^}]*\})/).forEach((part, i) => {
        const hole = part.startsWith("${");
        out.push(
          <span key={`${m.index}-${i}`} style={{ color: hole ? syntax.keyword : syntax.string }}>
            {hole ? <>{"${"}{paint(part.slice(2, -1))}{"}"}</> : part}
          </span>,
        );
      });
      continue;
    }
    out.push(<span key={m.index} style={{ color: shade(token, text.slice(m.index + token.length)) }}>{token}</span>);
  }
  return out;
}

/** One line of TypeScript in syntax colours. */
export const Line = ({ text }: { text: string }) => <>{paint(text)}</>;

/** Editors draw code without ligatures. */
export const PLAIN_MONO = { fontVariantLigatures: "none", fontFeatureSettings: '"liga" 0, "calt" 0', whiteSpace: "pre" } as const;
