import { font, themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";

/**
 * The panel under the editor with its Terminal open. `lines` come from demo/recorded/terminal.json; `shown` of them have been printed.
 * Anchors: `terminal`, `term-0`, `term-1`... and `term.pass` around the lines "pass" and "fail".
 */
export const Terminal = ({ lines, shown = lines.length, title, theme, size = 14, compact }: { lines: readonly string[]; shown?: number; title: string; theme: ThemeName; size?: number; compact?: boolean }) => {
  const c = themes[theme];
  // Zero counters say nothing; a small panel leaves them out.
  const kept = lines.map((text, i) => ({ text, i })).filter(({ text }) => !compact || !/^ℹ (suites|cancelled|skipped|todo) 0$/.test(text));
  const high = Math.round(size * 1.5);
  const colour = (text: string) => (text.startsWith("✔") ? c.success : text.startsWith("✖") ? c.danger : text.startsWith("ℹ") ? c.info : text.startsWith("[CodeMCP]") ? c.text3 : c.text);
  const line = ({ text, i }: { text: string; i: number }) => (
    <div key={i} data-a={`term-${i}`} style={{ height: high, width: "fit-content", color: colour(text), fontWeight: /^ℹ (pass|fail)/.test(text) ? 700 : undefined, visibility: i < shown ? undefined : "hidden" }}>
      {text.startsWith("$ ") ? <><span style={{ color: c.text3 }}>$ </span><b>{text.slice(2)}</b></> : text || " "}
    </div>
  );
  const from = kept.findIndex(({ text }) => /^ℹ pass/.test(text));
  return (
    <div data-a="terminal" style={{ position: "absolute", inset: 0, background: c.chrome, borderTop: `1px solid ${c.line}`, display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 20, height: 34, padding: "0 14px", flex: "none", font: `500 12.5px/1 ${font.ui}`, color: c.text3 }}>
        {["Problems", "Output", "Debug Console"].map((x) => <span key={x}>{x}</span>)}
        <span style={{ color: c.text, height: 34, display: "flex", alignItems: "center", boxShadow: `inset 0 -2px ${c.accent}` }}>Terminal</span>
        <span data-a="term.title" style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 7, color: c.text2 }}><Icon name="terminal" size={14} />{title}</span>
        <Icon name="close" size={14} />
      </div>
      <div style={{ padding: "4px 16px", overflow: "hidden", font: `450 ${size}px/${high}px ${font.mono}`, fontVariantLigatures: "none", whiteSpace: "pre" }}>
        {(from < 0 ? kept : kept.slice(0, from)).map(line)}
        {from >= 0 && <div data-a="term.pass" style={{ width: "fit-content" }}>{kept.slice(from, from + 2).map(line)}</div>}
        {from >= 0 && kept.slice(from + 2).map(line)}
      </div>
    </div>
  );
};
