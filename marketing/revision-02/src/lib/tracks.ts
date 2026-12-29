import { useEffect, useState } from "react";
import { cancelRender, continueRender, delayRender, staticFile } from "remotion";
import { SHOTS, type ShotId } from "./timeline.ts";
import type { Point } from "./Surface.tsx";

export type SurfaceName = "chat" | "editor" | "approval" | "mark" | "home0" | "home1" | "home2" | "home3";
interface Placement {
  /** Corners in 0..1 screen space: top left, top right, bottom right, bottom left. */
  quad: [Point, Point, Point, Point];
  blur: number;
}
type Track = Record<string, Partial<Record<SurfaceName, Placement>>>;
export type Tracks = Partial<Record<ShotId, Track>>;

/** Camera tracks exported by Blender, loaded once before the first frame is captured. */
export function useTracks(): Tracks | null {
  const [tracks, setTracks] = useState<Tracks | null>(null);
  const [handle] = useState(() => delayRender("camera tracks"));
  useEffect(() => {
    Promise.all(
      SHOTS.map(async ({ id }) => {
        const r = await fetch(staticFile(`tracks/${id}.json`));
        if (!r.ok) throw new Error(`no camera track for ${id}: run blender/render.py -- ${id} --tracks`);
        return [id, (await r.json()) as Track] as const;
      }),
    )
      .then((all) => {
        setTracks(Object.fromEntries(all));
        continueRender(handle);
      })
      .catch(cancelRender);
  }, [handle]);
  return tracks;
}
