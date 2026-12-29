import type { ReactNode } from "react";
import { font, ramp, themes } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";

const c = themes.dark;
const TOKEN = /("[^"]*"|'[^']*'|`[^`]*`)|\b(const|export|function|return|import|from)\b/;
const Js = ({ line }: { line: string }): ReactNode => line.split(TOKEN).map((s, i) => (!s ? null : <span key={i} style={{ color: i % 3 === 1 ? "#CE9178" : i % 3 === 2 ? "#6FAEDB" : undefined }}>{s}</span>));

/** A line of the file; `at` is the frame at which it arrives, `until` when it is replaced. */
export interface Row { text: string; at?: number; until?: number; }

/** One file and one terminal of a plain code editor. */
export const Bench = ({ file, rows, terminal }: { file: string; rows: Row[]; terminal: ReactNode }) => {
  const t = useT();
  return (
    <div data-crop style={{ position: "absolute", inset: 0, overflow: "hidden", background: c.editor, color: c.text, font: `450 14.5px/23px ${font.mono}`, letterSpacing: "-0.01em" }}>
      <div style={{ height: 40, display: "flex", background: c.chrome, borderBottom: `1px solid ${c.line}`, font: `550 15px/38px ${font.ui}` }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 18px", background: c.editor, borderTop: `2px solid ${c.accent}` }}><Icon name="file-code" size={16} color={c.text2} />{file}</span>
      </div>
      <div style={{ paddingTop: 12 }}>
        {rows.filter((r) => t >= (r.at ?? 0) && t < (r.until ?? 1e9)).map((r, i) => {
          const p = r.at === undefined ? 1 : ramp(t, r.at, r.at + 12);
          const lit = r.at === undefined ? 0 : p * (1 - ramp(t, r.at + 10, r.at + 40));
          return (
            <div key={i} style={{ display: "flex", height: 23 * p, overflow: "hidden", whiteSpace: "pre", opacity: p, background: `rgb(236 234 225 / ${0.2 * lit})` }}>
              <span style={{ width: 40, flex: "none", paddingRight: 14, boxSizing: "border-box", textAlign: "right", color: c.text3 }}>{i + 1}</span><span><Js line={r.text} /></span>
            </div>
          );
        })}
      </div>
      <div data-a="terminal" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 176, borderTop: `1px solid ${c.lineStrong}`, background: c.editor, padding: "10px 18px", boxSizing: "border-box" }}>
        <div style={{ font: `600 13px/22px ${font.ui}`, letterSpacing: 0, color: c.text2 }}>Terminal</div>
        <div style={{ marginTop: 4 }}>{terminal}</div>
      </div>
    </div>
  );
};

/** `npm test`, typed by hand, and what it says. */
export const Run = ({ typed, answered, text, picked = 1e9 }: { typed: number; answered: number; text: string; picked?: number }) => {
  const t = useT();
  const o = ramp(t, answered, answered + 8);
  return (
    <>
      <div><span style={{ color: c.text3 }}>&gt; </span>{"npm test".slice(0, Math.round(ramp(t, typed, Math.min(typed + 24, answered - 4), 0, 8, (x) => x)))}</div>
      {o > 0 && (
        <div style={{ opacity: o, color: c.danger }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650 }}><Icon name="error" size={16} color={c.danger} />Tests failed</div>
          <span style={{ background: `rgb(236 234 225 / ${0.24 * ramp(t, picked - 4, picked + 4)})` }}>{text}</span>
        </div>
      )}
    </>
  );
};
