import { AbsoluteFill, Img, staticFile, useVideoConfig } from "remotion";
import { color, ramp, travel } from "./lib/tokens.ts";
import { T, shot } from "./lib/timeline.ts";
import type { Tracks } from "./lib/tracks.ts";
import { Line } from "./type/Line.tsx";

/** The official wordmark file: 302.49 x 96, its monogram on a 100-unit grid at (3, 3), scale 0.9. */
const FILE = { w: 302.49, h: 96, mark: { x: 3, y: 3, scale: 0.9 } };
const PAPER = "#F1E7D7"; // the sunlit wall behind the object
const RESTING = 880; // width of the wordmark at rest

/**
 * The object becomes its own printed mark: the unchanged official file fades in exactly over the front face of the piece,
 * then travels to its place while a straight edge uncovers the name.
 */
export function Lockup({ f, tracks }: { f: number; tracks: Tracks }) {
  const { width: W, height: H } = useVideoConfig();
  if (f < T.flat) return null;
  const { from, to } = shot("lockup");
  const last = tracks.lockup?.[Math.min(to - 1, Math.max(from, T.flat + 30))]?.mark;
  if (!last) return null;
  const [tl, tr] = last.quad;
  const grid = (tr[0] - tl[0]) * W; // width of the 100-unit grid on screen
  const s0 = grid / 100 / FILE.mark.scale;
  const x0 = tl[0] * W - FILE.mark.x * s0;
  const y0 = tl[1] * H - FILE.mark.y * s0;
  const s1 = RESTING / FILE.w;
  const x1 = (W - RESTING) / 2;
  const y1 = 330;
  const k = ramp(f, T.wordmark - 26, T.wordmark + 34, 0, 1, travel);
  const s = s0 * (s1 / s0) ** k; // scale changes at a constant rate, as a camera would see it
  const m = (s - s0) / (s1 - s0);
  const x = x0 + (x1 - x0) * m;
  const y = y0 + (y1 - y0) * m;
  const name = ramp(f, T.wordmark + 6, T.wordmark + 46);
  const markEdge = 33.2; // percent of the file's width that holds the monogram
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ background: PAPER, opacity: ramp(f, T.flat + 14, T.flat + 34, 0, 1, travel) }} />
      <Img
        src={staticFile("brand/codemcp-wordmark-light.svg")}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: FILE.w * s,
          height: FILE.h * s,
          opacity: ramp(f, T.flat + 10, T.flat + 24, 0, 1, travel),
          clipPath: `inset(0 ${(100 - markEdge) * (1 - name)}% 0 0)`,
        }}
      />
      <Line f={f} from={T.titlePiece} cut={to} x={W / 2} y={664} size={84} align="center" rows={["Your AI, in your editor, on your say-so."]} />
      <Line f={f} from={T.titleFree} cut={to} x={W / 2} y={800} size={54} align="center" ink={color.inkSoft} style={{ letterSpacing: "-0.01em" }} rows={["Free and open source. Install it from the VS Code Marketplace."]} />
    </AbsoluteFill>
  );
}
