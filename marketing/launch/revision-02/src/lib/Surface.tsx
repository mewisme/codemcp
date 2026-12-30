import type { CSSProperties, ReactNode } from "react";

export type Point = [number, number];
export type Quad = [Point, Point, Point, Point];

/** CSS matrix that maps a w x h box to a quad (top left, top right, bottom right, bottom left; screen pixels). */
export function quadMatrix(w: number, h: number, q: Quad): string {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const k = (dx1 * dy3 - dx3 * dy1) / det;
  const a = x1 - x0 + g * x1;
  const b = x3 - x0 + k * x3;
  const d = y1 - y0 + g * y1;
  const e = y3 - y0 + k * y3;
  return `matrix3d(${[a / w, d / w, 0, g / w, b / h, e / h, 0, k / h, 0, 0, 1, 0, x0, y0, 0, 1].join(",")})`;
}

export function Surface(props: {
  w: number;
  h: number;
  quad: Quad;
  /** Defocus in screen pixels. */
  blur?: number;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const { w, h, quad, blur = 0, style, children } = props;
  // the filter runs before the matrix, in surface pixels
  const scale = Math.hypot(quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]) / w;
  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: w,
        height: h,
        transformOrigin: "0 0",
        transform: quadMatrix(w, h, quad),
        filter: blur > 0.3 ? `blur(${blur / scale}px)` : undefined,
        ...style,
      }}
    >
      {children}
    </div>
  );
}
