import type { ReactNode } from "react";
import { font, themes, type ThemeName } from "../../lib/design";
import { compare, highlight, syntax, type Language, type Token } from "./code";

const PLAIN = { fontVariantLigatures: "none", fontFeatureSettings: '"liga" 0, "calt" 0', whiteSpace: "pre" } as const;
const wash = (color: string, amount: number) => `color-mix(in srgb, ${color} ${amount}%, transparent)`;

/** A named part of a line: an anchor for camera, cursor and marks, washed with `tone` when it has one. `p` lets the wash grow. */
export interface Part { line: number; text: string; a: string; tone?: "clay" | "green" | "red"; p?: number }

const Paint = ({ tokens, theme }: { tokens: Token[]; theme: ThemeName }) => <>{tokens.map(([text, kind], i) => <span key={i} style={{ color: syntax[theme][kind] }}>{text}</span>)}</>;

const Named = ({ parts, line, text, theme }: { parts: Part[]; line: number; text: string; theme: ThemeName }) => {
  const c = themes[theme];
  return parts.filter((p) => p.line === line).map((p) => {
    const col = text.indexOf(p.text);
    if (col < 0) throw new Error(`line ${line} has no "${p.text}"`);
    const tone = p.tone && { clay: c.accent, green: c.success, red: c.danger }[p.tone];
    return <span key={p.a} data-a={p.a} style={{ position: "absolute", left: `${col}ch`, width: `${p.text.length * (p.p ?? 1)}ch`, top: 1, bottom: 1, borderRadius: 4, background: tone && wash(tone, 26), boxShadow: tone && `0 0 0 1px ${wash(tone, 50)}` }} />;
  });
};

/**
 * A file in the editor. Anchors: `line-6` for every line and the names of `parts`. `size` is the type size, lines are 1.55 times as high.
 * `fresh` marks lines that just landed (`glow` 1 to 0 is the flash), `changed` puts Git's bar in the gutter, `breakpoint` the red dot.
 */
export const CodeEditor = ({ code, language = "js", theme, size = 14, first = 1, current, caret, changed = [], fresh = [], glow = 0, breakpoint, parts = [] }: {
  code: string; language?: Language; theme: ThemeName; size?: number; first?: number; current?: number; caret?: { line: number; column: number };
  changed?: number[]; fresh?: number[]; glow?: number; breakpoint?: { line: number; p?: number }; parts?: Part[];
}) => {
  const c = themes[theme];
  const lines = highlight(code, language);
  const texts = code.split("\n");
  const high = Math.round(size * 1.55);
  return (
    <div data-a="code" style={{ position: "absolute", inset: 0, overflow: "hidden", padding: "6px 0", background: c.editor, font: `450 ${size}px/${high}px ${font.mono}`, ...PLAIN }}>
      {lines.slice(first - 1).map((tokens, i) => {
        const n = first + i;
        const isNew = fresh.includes(n);
        return (
          <div key={n} data-a={`line-${n}`} style={{ position: "relative", height: high, display: "flex", background: isNew && glow > 0 ? wash(c.success, 30 * glow) : current === n ? wash(c.text, 4.5) : undefined }}>
            <span style={{ position: "relative", width: "7ch", textAlign: "right", paddingRight: "2.4ch", boxSizing: "border-box", flex: "none", color: current === n ? c.text2 : c.text3, opacity: current === n ? 1 : 0.75 }}>
              {breakpoint?.line === n && <span data-a="breakpoint" style={{ position: "absolute", left: "0.9ch", top: high / 2 - size * 0.38, width: size * 0.76, height: size * 0.76, borderRadius: size, background: "#D63A2C", transform: `scale(${breakpoint.p ?? 1})` }} />}
              {n}
              {(changed.includes(n) || isNew) && <span style={{ position: "absolute", right: "0.7ch", top: 0, bottom: 0, width: 3, background: c.info }} />}
            </span>
            <span style={{ position: "relative", flex: "none" }}>
              <Named parts={parts} line={n} text={texts[n - 1] ?? ""} theme={theme} />
              <span style={{ position: "relative" }}><Paint tokens={tokens} theme={theme} /></span>
              {caret?.line === n && <span style={{ position: "absolute", left: `${caret.column - 1}ch`, top: 2, bottom: 2, width: 2, background: c.text }} />}
            </span>
          </div>
        );
      })}
    </div>
  );
};

/** VS Code's inline Git comparison. Anchors: `line-29` (number after the change), `was-37` (removed line) and the names of `parts` (added or kept lines). */
export const DiffEditor = ({ before, after, language = "js", theme, size = 14, first = 1, parts = [] }: {
  before: string; after: string; language?: Language; theme: ThemeName; size?: number; first?: number; parts?: Part[];
}) => {
  const c = themes[theme];
  const old = highlight(before, language), now = highlight(after, language);
  const texts = after.split("\n");
  const rows = compare(before.split("\n"), texts);
  const high = Math.round(size * 1.55);
  const start = rows.findIndex((r) => (r.after ?? 0) >= first);
  return (
    <div data-a="diff" style={{ position: "absolute", inset: 0, overflow: "hidden", padding: "6px 0", background: c.editor, font: `450 ${size}px/${high}px ${font.mono}`, ...PLAIN }}>
      {rows.slice(start).map((r) => {
        const tone = r.kind === "added" ? c.success : r.kind === "removed" ? c.danger : undefined;
        return (
          <div key={`${r.before}-${r.after}`} data-a={r.after ? `line-${r.after}` : `was-${r.before}`} style={{ position: "relative", height: high, display: "flex", background: tone && wash(tone, theme === "dark" ? 21 : 16) }}>
            {[r.before, r.after].map((n, i) => <span key={i} style={{ width: "4.2ch", textAlign: "right", flex: "none", color: c.text3, opacity: 0.8 }}>{n}</span>)}
            <span style={{ width: "3ch", textAlign: "center", flex: "none", color: tone, fontWeight: 700 }}>{r.kind === "added" ? "+" : r.kind === "removed" ? "−" : ""}</span>
            <span style={{ position: "relative", flex: "none" }}>
              {r.after !== undefined && <Named parts={parts} line={r.after} text={texts[r.after - 1] ?? ""} theme={theme} />}
              <span style={{ position: "relative" }}><Paint tokens={(r.after ? now[r.after - 1] : old[r.before! - 1]) ?? []} theme={theme} /></span>
            </span>
          </div>
        );
      })}
    </div>
  );
};

/** Text of an editor without a file: a page or a short message in the middle. */
export const EmptyEditor = ({ theme, children }: { theme: ThemeName; children?: ReactNode }) => (
  <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: themes[theme].editor, color: themes[theme].text3, font: `450 15px/22px ${font.ui}` }}>{children}</div>
);
