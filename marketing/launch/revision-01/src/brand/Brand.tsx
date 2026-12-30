import { evolvePath, getLength, getPointAtLength } from "@remotion/paths";
import type { CSSProperties } from "react";
import { Img, staticFile } from "remotion";
import { color } from "../design/tokens.ts";
import { MONOGRAM_PATH } from "./monogram.ts";

export type Surface = "dark" | "light";

/** Official logo files, used unchanged. `surface` names the background they are drawn on. */
export function Mark({ surface, size, variant = "solid", style }: { surface: Surface; size: number; variant?: "solid" | "regular"; style?: CSSProperties }) {
  return <Img src={staticFile(`brand/codemcp-${variant}-${surface}.svg`)} style={{ width: size, height: size, ...style }} />;
}

/** The official wordmark (aspect 302.49 × 96). */
export function Wordmark({ surface, width, style }: { surface: Surface; width: number; style?: CSSProperties }) {
  return <Img src={staticFile(`brand/codemcp-wordmark-${surface}.svg`)} style={{ width, height: (width * 96) / 302.49, ...style }} />;
}

const LENGTH = getLength(MONOGRAM_PATH);

/** The monogram drawn as one continuous line, 0 → 1. The film's recurring "thread". */
export function MonogramStroke({ progress, size, stroke = color.accent, width = 7, head = true, glow = 0.5 }: {
  progress: number; size: number; stroke?: string; width?: number; head?: boolean; glow?: number;
}) {
  const p = Math.min(1, Math.max(0, progress));
  const { strokeDasharray, strokeDashoffset } = evolvePath(p, MONOGRAM_PATH);
  const tip = p > 0 && p < 1 ? getPointAtLength(MONOGRAM_PATH, p * LENGTH) : null;
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" style={{ overflow: "visible", filter: glow ? `drop-shadow(0 0 ${size * 0.03 * glow}px ${stroke})` : undefined }}>
      {p > 0 && (
        <path d={MONOGRAM_PATH} fill="none" stroke={stroke} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={strokeDasharray} strokeDashoffset={strokeDashoffset} />
      )}
      {head && tip && <circle cx={tip.x} cy={tip.y} r={width * 0.75} fill="#fff4ee" />}
    </svg>
  );
}

/**
 * The thread as a free path in stage coordinates: a line that draws from 0 to `progress` with a bright head.
 * `tail` < 1 keeps only the last part of the line (a travelling pulse).
 */
export function Thread({ d, progress, width = 4, tail = 1, stroke = color.accent, opacity = 1, head = true }: {
  d: string; progress: number; width?: number; tail?: number; stroke?: string; opacity?: number; head?: boolean;
}) {
  const length = getLength(d);
  const end = Math.min(1, Math.max(0, progress)) * length;
  const start = Math.max(0, end - tail * length);
  if (end <= 0) return null;
  const tip = getPointAtLength(d, end);
  return (
    <svg width={1920} height={1080} viewBox="0 0 1920 1080" style={{ position: "absolute", inset: 0, overflow: "visible", opacity }}>
      <path d={d} fill="none" stroke={stroke} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={`${end - start} ${length + 10}`} strokeDashoffset={-start} style={{ filter: `drop-shadow(0 0 ${width * 2.5}px ${stroke})` }} />
      {head && progress < 1 && tip && <circle cx={tip.x} cy={tip.y} r={width * 1.6} fill="#fff1ea" style={{ filter: `drop-shadow(0 0 ${width * 4}px ${stroke})` }} />}
    </svg>
  );
}
