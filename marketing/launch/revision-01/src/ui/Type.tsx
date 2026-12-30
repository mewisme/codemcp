import type { CSSProperties, ReactNode } from "react";
import { color, font } from "../design/tokens.ts";
import { ease, tween } from "../design/motion.ts";

/** Display type: the film's one headline voice. */
export const display: CSSProperties = {
  fontFamily: font.sans,
  fontWeight: 750,
  letterSpacing: "-0.04em",
  lineHeight: 1.04,
  color: color.text,
  margin: 0,
  fontFeatureSettings: '"ss01"',
};

/**
 * Words rise out of a mask, one after another; `out` (frame) sends them up and away together.
 * `accent` lists words painted with the brand colour.
 */
export function Reveal({ text, frame, start, stagger = 4, size = 96, out, accent = [], style, align = "center" }: {
  text: string; frame: number; start: number; stagger?: number; size?: number; out?: number;
  accent?: readonly string[]; style?: CSSProperties; align?: "left" | "center";
}) {
  const words = text.split(" ");
  return (
    <div style={{ ...display, fontSize: size, display: "flex", flexWrap: "wrap", justifyContent: align === "center" ? "center" : "flex-start", columnGap: size * 0.24, ...style }}>
      {words.map((word, i) => {
        const at = start + i * stagger;
        const inT = tween(frame, at, 34);
        const outT = out === undefined ? 0 : tween(frame, out + i * 1.5, 18, 0, 1, ease.exit);
        return (
          <span key={i} style={{ display: "inline-block", overflow: "hidden", padding: `${size * 0.04}px ${size * 0.03}px ${size * 0.14}px`, margin: `0 ${-size * 0.03}px ${-size * 0.14}px` }}>
            <span style={{ display: "inline-block", transform: `translateY(${(1 - inT) * 110 - outT * 115}%)`, opacity: Math.min(1, inT * 3) * (1 - outT), color: accent.includes(word) ? color.accent : undefined }}>
              {word}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/** Small uppercase label with a clay rule. */
export function Eyebrow({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 14, fontFamily: font.sans, fontWeight: 700, fontSize: 20, letterSpacing: "0.22em", textTransform: "uppercase", color: color.accentText, ...style }}>
      <span style={{ width: 34, height: 2, background: color.accent }} />
      {children}
    </div>
  );
}
