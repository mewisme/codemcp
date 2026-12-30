import { AbsoluteFill, Img, useVideoConfig } from "remotion";
import type { ReactNode } from "react";
import { plateUrl, useMatte } from "./lib/plates.ts";
import { Surface, type Point, type Quad } from "./lib/Surface.tsx";
import type { Tracks } from "./lib/tracks.ts";
import { shotAt } from "./lib/timeline.ts";
import { Approval } from "./surfaces/Approval.tsx";
import { Chat } from "./surfaces/Chat.tsx";
import { Editor } from "./surfaces/Editor.tsx";

const SURFACES: { key: "chat" | "editor" | "approval"; w: number; h: number; Draw: (p: { f: number }) => ReactNode }[] = [
  { key: "chat", w: 760, h: 1080, Draw: Chat },
  { key: "editor", w: 1728, h: 1080, Draw: Editor },
  { key: "approval", w: 1440, h: 1080, Draw: Approval },
];

/** One Blender frame with the interface printed on its slabs. */
export function Plate({ f, tracks }: { f: number; tracks: Tracks }) {
  const { width: W, height: H } = useVideoConfig();
  const { id } = shotAt(f);
  const placed = tracks[id]?.[f] ?? {};
  // Only the flight through the housing has anything in front of the interface.
  const matted = id === "piece";
  const matte = useMatte(f, matted);
  const mask = matte
    ? { maskImage: `url(${matte})`, maskSize: "100% 100%", maskMode: "luminance" as const }
    : {};
  return (
    <AbsoluteFill style={{ background: "#000" }}>
      <Img src={plateUrl(f)} style={{ width: "100%", height: "100%" }} />
      {(!matted || matte) && (
        <AbsoluteFill style={{ mixBlendMode: "multiply", ...mask }}>
          {SURFACES.map(({ key, w, h, Draw }) => {
            const now = placed[key];
            if (!now) return null;
            const px = (q: Quad): Quad => q.map(([x, y]): Point => [x * W, y * H]) as Quad;
            const here = px(now.quad);
            const before = px(tracks[id]?.[f - 1]?.[key]?.quad ?? now.quad);
            const after = px(tracks[id]?.[f + 1]?.[key]?.quad ?? now.quad);
            // The shutter is open for half a frame, centred on it. Fast slabs get the blur Blender gave them: the mean of
            // several projections along the way, built by laying the n-th over the others at an opacity of 1/n.
            const travelled = Math.max(...here.map(([x, y], i) => Math.hypot(x - (before[i]?.[0] ?? x), y - (before[i]?.[1] ?? y))));
            const n = Math.min(12, Math.max(1, Math.ceil(travelled / 3)));
            return Array.from({ length: n }, (_, k) => {
              const t = n === 1 ? 0 : (k / (n - 1) - 0.5) / 2;
              const to = t < 0 ? before : after;
              const quad = here.map(([x, y], i): Point => {
                const [u, v] = to[i] ?? [x, y];
                return [x + (u - x) * Math.abs(t), y + (v - y) * Math.abs(t)];
              }) as Quad;
              return (
                <Surface key={`${key}${k}`} w={w} h={h} quad={quad} blur={(now.blur * W) / 1920} style={{ opacity: 1 / (k + 1) }}>
                  <Draw f={f} />
                </Surface>
              );
            });
          })}
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
}
