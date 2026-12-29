import type { ReactNode } from "react";
import transcript from "../../../demo/recorded/transcript.json" with { type: "json" };
import { practice } from "../../../demo/feature.mjs";
import { color, font, ramp, type ThemeName } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { applyEdits, CodeEditor, type Part } from "../../surfaces/vscode";

export const FOLDER = "task-board-practice";
/** What the practice client really read, and the same file after the change that was allowed. */
export const before = (transcript as { id: string; result: string }[]).find((x) => x.id === "practice.read")!.result;
export const after = applyEdits(before, practice.revised.edits);

export const File = ({ theme, text, size, landed, current, parts, breakpoint }: { theme: ThemeName; text: string; size: number; landed?: number; current?: number; parts?: Part[]; breakpoint?: number }) => {
  const t = useT();
  return (
    <CodeEditor code={text} theme={theme} size={size} current={current} parts={parts} changed={text === after ? [6] : []} fresh={landed === undefined ? [] : [6]}
      glow={landed === undefined ? 0 : ramp(t, landed, landed + 8) - ramp(t, landed + 40, landed + 100)} breakpoint={breakpoint === undefined ? undefined : { line: 6, p: ramp(t, breakpoint, breakpoint + 16) }} />
  );
};

/** Something the chat said or did, set as large type beside a window. */
export const Said = ({ x, y, w, at, out, who, children, tone }: { x: number; y: number; w: number; at: number; out?: number; who: string; children: ReactNode; tone?: string }) => {
  const t = useT();
  const p = ramp(t, at, at + 26), o = p * (out === undefined ? 1 : 1 - ramp(t, out, out + 12));
  return o <= 0 ? null : (
    <div style={{ position: "absolute", left: x, top: y + (1 - p) * 26, width: w, opacity: o }}>
      <div style={{ font: `500 26px/34px ${font.ui}`, color: color.soft }}>{who}</div>
      <div style={{ marginTop: 6, font: `600 36px/47px ${font.title}`, letterSpacing: "-0.015em", color: tone ?? color.ink, textWrap: "balance" }}>{children}</div>
    </div>
  );
};

/** A person and the tasks the filter would show. */
export const Person = ({ x, y, w, at, out, name, sees, ok }: { x: number; y: number; w: number; at: number; out: number; name: string; sees: string; ok: boolean }) => {
  const t = useT();
  const p = ramp(t, at, at + 26), v = ramp(t, at + 20, at + 36), o = Math.min(p, 1 - ramp(t, out, out + 12));
  const tone = ok ? color.green : color.red;
  return o <= 0 ? null : (
    <div style={{ position: "absolute", left: x + (1 - p) * 50, top: y, width: w, height: 104, opacity: o, display: "flex", alignItems: "center", gap: 20, font: `600 31px/38px ${font.ui}`, color: color.ink, whiteSpace: "nowrap" }}>
      <span style={{ width: 72, height: 72, flex: "none", borderRadius: 36, display: "grid", placeItems: "center", background: color.ink, color: "#fff", font: `600 32px/40px ${font.title}` }}>{name[0]}</span>
      <span>{name}<br /><span style={{ fontWeight: 500, color: tone, opacity: v }}>{sees}</span></span>
      <span style={{ marginLeft: "auto", width: 44, height: 44, borderRadius: 22, display: "grid", placeItems: "center", background: tone, transform: `scale(${v})` }}><Icon name={ok ? "check" : "close"} size={27} color="#fff" /></span>
    </div>
  );
};
