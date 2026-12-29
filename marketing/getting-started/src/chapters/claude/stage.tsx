import type { ReactNode } from "react";
import { color, font, ramp, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { chapter, clock } from "../../lib/timeline";
import { boxAt, type Glide } from "../../ui/Window";
import { Icon } from "../../ui/Icon";

/** Something copied, on its way from one window to the next: the clay line of the film as a slip of text. */
export const Slip = ({ text, icon = "link", path, until }: { text: string; icon?: string; path: Glide[]; until: number }) => {
  const t = useT(), from = path[0]!.at;
  if (t < from || t >= until) return null;
  const b = boxAt(t, path), o = Math.min(ramp(t, from, from + 10), 1 - ramp(t, until - 7, until));
  return (
    <div style={{ position: "absolute", left: b.x, top: b.y, width: b.w, height: b.h, boxSizing: "border-box", borderRadius: b.h / 2, display: "flex", alignItems: "center", justifyContent: "center", gap: 12, background: color.clayFill, color: "#fff", boxShadow: "0 16px 34px -16px rgb(80 56 36 / 0.7)", opacity: o, font: `560 24px/32px ${font.mono}`, letterSpacing: "-0.03em", whiteSpace: "nowrap" }}>
      <Icon name={icon} size={24} color="#fff" />{text}
    </div>
  );
};

/** The end of every other route: back to the common way. */
export const GoOn = ({ x, y, from, to, children }: { x: number; y: number; from: number; to: number; children?: ReactNode }) => {
  const t = useT(), o = span(t, from, to);
  return o <= 0 ? null : <div style={{ position: "absolute", left: x, top: y, height: 76, display: "flex", alignItems: "center", gap: 16, padding: "0 34px 2px 26px", borderRadius: 38, background: color.ink, color: "#fff", opacity: o, font: `580 31px/74px ${font.ui}`, whiteSpace: "nowrap" }}><Icon name="arrow-left" size={32} color="#E2997C" />Connected? Go on at {clock(chapter("decide").from)}{children}</div>;
};

/** A quiet line under or beside a window, for the viewer who comes from somewhere else. */
export const Hint = ({ x, y, w, from, to, icon = "info", children }: { x: number; y: number; w?: number; from: number; to: number; icon?: string; children: ReactNode }) => {
  const t = useT(), o = span(t, from, to);
  return o <= 0 ? null : <div style={{ position: "absolute", left: x, top: y, width: w, display: "flex", gap: 14, opacity: o, color: color.ink, font: `560 29px/40px ${font.ui}`, letterSpacing: "-0.006em" }}><Icon name={icon} size={32} color={color.clay} /><span>{children}</span></div>;
};
