import type { CSSProperties, ReactNode } from "react";
import { AbsoluteFill } from "remotion";
import { ease, track } from "./motion.ts";

export interface CameraKey {
  f: number;
  /** World point (px in the 1920×1080 stage) placed at the screen centre. */
  x?: number;
  y?: number;
  /** Zoom factor. */
  z?: number;
  /** Degrees. */
  rx?: number;
  ry?: number;
  rz?: number;
}

export interface CameraState { x: number; y: number; z: number; rx: number; ry: number; rz: number }

const DEFAULT: CameraState = { x: 960, y: 540, z: 1, rx: 0, ry: 0, rz: 0 };

/** Resolves a camera path at `frame`. Unset channels keep their previous key's value. */
export function cameraAt(frame: number, keys: readonly CameraKey[], easing: (t: number) => number = ease.swift): CameraState {
  const state = { ...DEFAULT };
  for (const channel of Object.keys(DEFAULT) as (keyof CameraState)[]) {
    let last = DEFAULT[channel];
    const points = keys.map((k) => {
      last = k[channel] ?? last;
      return [k.f, last] as const;
    });
    if (points.length) state[channel] = track(frame, points, easing);
  }
  return state;
}

/**
 * A 3D camera over a 1920×1080 world. Children are laid out in world coordinates; give them
 * `transform: translateZ(...)` for depth and parallax.
 */
export function Camera({ state, children, style }: { state: CameraState; children: ReactNode; style?: CSSProperties }) {
  const { x, y, z, rx, ry, rz } = state;
  return (
    <AbsoluteFill style={{ perspective: 2400, perspectiveOrigin: "50% 50%", ...style }}>
      <AbsoluteFill
        style={{
          transformStyle: "preserve-3d",
          transformOrigin: "960px 540px",
          transform: `scale(${z}) rotateX(${rx}deg) rotateY(${ry}deg) rotateZ(${rz}deg) translate3d(${960 - x}px, ${540 - y}px, 0)`,
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
