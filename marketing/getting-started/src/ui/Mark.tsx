import type { CSSProperties } from "react";
import { color } from "../lib/design";
import { LETTERS, MONOGRAM, WORDMARK } from "./monogram";

/** Lettering colour of the official wordmark for light surfaces. */
const NAME = "#201F1D";

/** The official monogram on its square grid of `size` px. The mark itself is 92 wide and 64 high of 100, in the middle. */
export const Mark = ({ size, fill = color.clay, style }: { size: number; fill?: string; style?: CSSProperties }) => (
  <svg width={size} height={size} viewBox="0 0 100 100" style={{ display: "block", overflow: "visible", ...style }}><path fill={fill} d={MONOGRAM} /></svg>
);

/** The official wordmark, `w` px wide. `name` from 0 to 1 uncovers the letters from the left; the monogram is always whole. */
export const Wordmark = ({ w, name = 1, style }: { w: number; name?: number; style?: CSSProperties }) => {
  const { x, y, scale } = WORDMARK.name;
  return (
    <svg width={w} height={(w * WORDMARK.h) / WORDMARK.w} viewBox={`0 0 ${WORDMARK.w} ${WORDMARK.h}`} style={{ display: "block", ...style }}>
      <path fill={color.clay} transform={`translate(${WORDMARK.mark.at} ${WORDMARK.mark.at}) scale(${WORDMARK.mark.scale})`} d={MONOGRAM} />
      <g style={{ clipPath: `inset(0 ${(1 - name) * 100}% 0 0)` }}>
        <g fill={NAME} transform={`translate(${x} ${y}) scale(${scale} ${-scale})`}>{LETTERS.map((l) => <path key={l.x} transform={`translate(${l.x} 0)`} d={l.d} />)}</g>
      </g>
    </svg>
  );
};
