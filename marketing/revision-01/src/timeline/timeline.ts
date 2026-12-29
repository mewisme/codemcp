/**
 * The single source of truth for time. 96 BPM, 4/4: one bar is exactly 150 frames at 60 FPS, so the
 * 30 bars of the score are the 4500 frames (75 s) of the film. Pure data: the audio renderer imports it too.
 */
export const BPM = 96;
export const BAR = 150;
export const BEAT = BAR / 4; // 37.5 frames
export const TOTAL = 30 * BAR; // 4500

export type SceneId = "middleware" | "thread" | "ask" | "investigate" | "two-tools" | "gate" | "green" | "anywhere" | "lockup";

export type TransitionKind = "cut" | "zoom-through" | "push-left" | "pull-back" | "iris-cream" | "whip" | "collapse";

export interface SceneSpec {
  id: SceneId;
  /** First frame and length on the film timeline. */
  from: number;
  duration: number;
  /** How the film leaves the previous scene for this one. */
  enter: TransitionKind;
}

const scene = (id: SceneId, fromBar: number, bars: number, enter: TransitionKind): SceneSpec => ({
  id,
  from: (fromBar - 1) * BAR,
  duration: bars * BAR,
  enter,
});

export const SCENES: readonly SceneSpec[] = [
  scene("middleware", 1, 3, "cut"),
  scene("thread", 4, 3, "cut"),
  scene("ask", 7, 2, "zoom-through"),
  scene("investigate", 9, 5, "push-left"),
  scene("two-tools", 14, 3, "pull-back"),
  scene("gate", 17, 5, "zoom-through"),
  scene("green", 22, 3, "push-left"),
  scene("anywhere", 25, 2, "whip"),
  scene("lockup", 27, 4, "collapse"),
];

/** Frames a scene renders before its start and after its end, for transitions. */
export const OVERLAP = 14;

export function sceneSpec(id: SceneId): SceneSpec {
  const s = SCENES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown scene ${id}`);
  return s;
}
