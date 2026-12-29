import type { CSSProperties, ReactNode } from "react";
import { color, font, ramp } from "../lib/design";
import { useT } from "../lib/clock";
import { beat } from "../lib/timeline";

/** Text that arrives word by word at `from` and leaves at `to`. The words keep their place, so nothing reflows. */
export const Words = ({ text, from, to = 1e9, step = 2.5, style }: { text: string; from: number; to?: number; step?: number; style?: CSSProperties }) => {
  const t = useT();
  if (t < from || t >= to) return null;
  return (
    <div style={{ opacity: 1 - ramp(t, to - 10, to), ...style }}>
      {text.split(" ").map((w, i) => {
        const p = ramp(t, from + i * step, from + i * step + 24);
        return <span key={i} style={{ display: "inline-block", whiteSpace: "pre", opacity: p, transform: `translateY(${(1 - p) * 0.32}em)` }}>{w}{" "}</span>;
      })}
    </div>
  );
};

/** Sizes: chapter 88, instruction 54, support 33, callout 28. */
export const type = {
  chapter: { font: `600 88px/96px ${font.title}`, letterSpacing: "-0.03em", color: color.ink, textWrap: "balance" },
  say: { font: `600 54px/62px ${font.title}`, letterSpacing: "-0.022em", color: color.ink, textWrap: "balance" },
  note: { font: `450 33px/44px ${font.ui}`, letterSpacing: "-0.006em", color: color.soft, textWrap: "balance" },
  callout: { font: `600 28px/36px ${font.ui}`, color: color.ink },
} satisfies Record<string, CSSProperties>;

/** The instruction of a beat, set once, where the shot has room for it. `dark` is for dark stages. */
export const Say = ({ id, x, y, w, align = "left", dark, from = beat(id).from + 4, to = beat(id).to, noteFrom }: {
  id: string; x: number; y: number; w: number; align?: "left" | "center"; dark?: boolean; from?: number; to?: number; noteFrom?: number;
}) => {
  const b = beat(id);
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, textAlign: align }}>
      <Words text={b.title} from={from} to={to} style={{ ...type.say, ...(dark ? { color: "#ECEBE6" } : {}) }} />
      {b.note && <Words text={b.note} from={noteFrom ?? from + 24} to={to} step={1.5} style={{ ...type.note, marginTop: 12, ...(dark ? { color: "#BBB8AE" } : {}) }} />}
    </div>
  );
};

/** A short label on the stage, outside every window. */
export const Callout = ({ x, y, from, to, children, tone = color.ink }: { x: number; y: number; from: number; to?: number; children: ReactNode; tone?: string }) => {
  const t = useT();
  const o = Math.min(ramp(t, from, from + 14), to === undefined ? 1 : 1 - ramp(t, to - 10, to));
  return o <= 0 ? null : <div style={{ position: "absolute", left: x, top: y + (1 - o) * 10, opacity: o, ...type.callout, color: tone, whiteSpace: "nowrap" }}>{children}</div>;
};
