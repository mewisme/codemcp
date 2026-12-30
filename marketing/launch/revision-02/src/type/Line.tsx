import type { CSSProperties, ReactNode } from "react";
import { interpolate } from "remotion";
import { color, font, ramp, travel } from "../lib/tokens.ts";

/**
 * The film's voice. A line is set like type on a press: each row is uncovered from its baseline by a straight edge, stays
 * still, and is covered again. Nothing floats in.
 */
export function Line(props: {
  f: number;
  from: number;
  /** The line has left by this frame ... */
  to?: number | undefined;
  /** ... or it stays until the picture is cut here. */
  cut?: number | undefined;
  x: number;
  y: number;
  size: number;
  rows: ReactNode[];
  align?: "left" | "center" | "right";
  ink?: string;
  /** Frames between rows. */
  step?: number;
  style?: CSSProperties;
}) {
  const { f, from, to, cut, x, y, size, rows, align = "left", ink = color.ink, step = 7, style } = props;
  if (f < from || f >= (cut ?? to ?? Infinity)) return null;
  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        transform: align === "center" ? "translateX(-50%)" : align === "right" ? "translateX(-100%)" : undefined,
        textAlign: align,
        whiteSpace: "nowrap",
        fontFamily: font.display,
        fontWeight: 500,
        fontSize: size,
        lineHeight: 1.12,
        letterSpacing: "-0.028em",
        color: ink,
        ...style,
      }}
    >
      {rows.map((row, i) => {
        const on = ramp(f, from + i * step, from + i * step + 22);
        const off = to === undefined ? 0 : ramp(f, to - 14, to, 0, 1, travel);
        const y0 = interpolate(on, [0, 1], [102, 0]) - off * 102;
        return (
          <div key={i} style={{ overflow: "hidden", padding: "0.04em 0.06em 0.16em", margin: "-0.04em -0.06em -0.16em" }}>
            <div style={{ transform: `translateY(${y0}%)` }}>{row}</div>
          </div>
        );
      })}
    </div>
  );
}
