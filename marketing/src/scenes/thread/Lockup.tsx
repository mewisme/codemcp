/**
 * The mark's life, shared by the reveal and the ending: the dot leaves centre, draws the monogram in one line,
 * the line fills in, and the official mark settles into its place inside the official wordmark.
 */
import { AbsoluteFill } from "remotion";
import { ease, lerp, tween } from "../../design/motion.ts";
import { color } from "../../design/tokens.ts";
import { Mark, MonogramStroke, Wordmark } from "../../brand/Brand.tsx";
import { Dot } from "./Dot.tsx";

export interface MarkTiming {
  /** The dot leaves (960, 540) for the path's start. */
  lead: number;
  /** Drawing starts and completes. */
  draw: number;
  done: number;
  /** The mark travels into the wordmark. */
  move: number;
  /** The wordmark's letters wipe in. */
  word: number;
}

/** Viewbox point where the monogram path starts. */
const START = { x: 24, y: 18 };

export function MarkToWordmark({ frame, timing, size, cy, wordWidth, wordCy }: {
  frame: number; timing: MarkTiming; size: number; cy: number; wordWidth: number; wordCy: number;
}) {
  const { lead, draw, done, move, word } = timing;
  const left = 960 - size / 2;
  const top = cy - size / 2;
  // The wordmark draws the mark with translate(3 3) scale(.9) in a 302.49 × 96 box.
  const k = wordWidth / 302.49;
  const wordLeft = 960 - wordWidth / 2;
  const wordTop = wordCy - (96 * k) / 2;

  const travel = tween(frame, lead, draw - lead, 0, 1, ease.swift);
  const drawn = tween(frame, draw, done - draw, 0, 1, ease.soft);
  const fill = tween(frame, done, 24, 0, 1, ease.soft);
  const slide = tween(frame, move, 44, 0, 1, ease.swift);
  const letters = tween(frame, word, 40);
  const landed = frame >= move + 44;
  const ring = tween(frame, done, 60);

  const markSize = lerp(size, 90 * k, slide);
  const markLeft = lerp(left, wordLeft + 3 * k, slide);
  const markTop = lerp(top, wordTop + 3 * k, slide);

  return (
    <AbsoluteFill>
      {frame >= done && ring < 1 && (
        <div style={{ position: "absolute", left: 960 - size * (0.45 + ring * 0.6), top: cy - size * (0.45 + ring * 0.6), width: size * (0.9 + ring * 1.2), height: size * (0.9 + ring * 1.2), borderRadius: "50%", border: `2px solid ${color.accent}`, opacity: (1 - ring) * 0.45 }} />
      )}
      {frame < draw && <Dot x={lerp(960, left + (START.x / 100) * size, travel)} y={lerp(540, top + (START.y / 100) * size, travel)} r={lerp(8, size * 0.018, travel)} />}
      {frame >= draw && fill < 1 && (
        <div style={{ position: "absolute", left, top, opacity: 1 - fill }}>
          <MonogramStroke progress={drawn} size={size} width={2.6} glow={0.8} />
        </div>
      )}
      {fill > 0 && !landed && <Mark surface="dark" size={markSize} style={{ position: "absolute", left: markLeft, top: markTop, opacity: fill }} />}
      {frame >= word && (
        <Wordmark
          surface="dark"
          width={wordWidth}
          style={{ position: "absolute", left: wordLeft, top: wordTop, clipPath: landed ? undefined : `inset(0 ${(1 - letters) * 69}% 0 31%)`, opacity: Math.min(1, letters * 2.5), transform: `translateX(${landed ? 0 : (1 - letters) * -24}px)` }}
        />
      )}
    </AbsoluteFill>
  );
}
