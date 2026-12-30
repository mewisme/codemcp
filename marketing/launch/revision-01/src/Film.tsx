/** The master composition: scenes on the timeline, the transitions between them, and the soundtrack. */
import { Audio } from "@remotion/media";
import type { CSSProperties, FC, ReactNode } from "react";
import { AbsoluteFill, Sequence, staticFile, useCurrentFrame } from "remotion";
import { SceneClock } from "./design/scene.tsx";
import { ease, tween } from "./design/motion.ts";
import { color } from "./design/tokens.ts";
import { OVERLAP, SCENES, type SceneId, type TransitionKind } from "./timeline/timeline.ts";
import { scenes } from "./scenes/index.ts";
import { Dither } from "./ui/kit.tsx";

/** How a scene looks while it arrives (t: 0 → 1) or leaves (t: 0 → 1). */
function transition(kind: TransitionKind, side: "in" | "out", t: number): CSSProperties {
  const k = side === "in" ? 1 - t : t; // 0 = at rest
  const blur = (px: number) => (k > 0.001 ? `blur(${(px * k).toFixed(2)}px)` : undefined);
  switch (kind) {
    case "cut":
      return {};
    case "zoom-through":
      return { transform: `scale(${side === "in" ? 1 - 0.22 * k : 1 + 0.55 * k})`, filter: blur(18), opacity: 1 - k };
    case "pull-back":
      return { transform: `scale(${side === "in" ? 1 + 0.3 * k : 1 - 0.3 * k})`, filter: blur(14), opacity: 1 - k };
    case "push-left":
      return { transform: `translateX(${side === "in" ? 1920 * k : -1920 * k}px)`, filter: blur(10) };
    case "whip":
      return { transform: `translateY(${side === "in" ? 1080 * k : -1080 * k}px)`, filter: blur(26) };
    case "iris-cream":
      return side === "in" ? { clipPath: `circle(${(1 - k) * 1160}px at 50% 50%)` } : { transform: `scale(${1 + 0.08 * k})` };
    case "collapse":
      return side === "in" ? { opacity: 1 - k } : { transform: `scale(${1 - 0.92 * k})`, filter: blur(10), opacity: 1 - k, borderRadius: 400 * k, overflow: "hidden" };
  }
}

/** Applies the incoming and outgoing transitions, each centred on its boundary. */
function Staged({ lead, enter, exit, duration, children }: { lead: number; enter: TransitionKind; exit: TransitionKind; duration: number; children: ReactNode }) {
  const local = useCurrentFrame() - lead;
  const inT = tween(local, -OVERLAP, OVERLAP * 2, 0, 1, ease.swift);
  const outT = tween(local, duration - OVERLAP, OVERLAP * 2, 0, 1, ease.swift);
  const style = exit !== "cut" && outT > 0 ? transition(exit, "out", outT) : enter !== "cut" && inT < 1 ? transition(enter, "in", inT) : {};
  return <AbsoluteFill style={style}>{children}</AbsoluteFill>;
}

function SceneSequence({ index }: { index: number }) {
  const spec = SCENES[index]!;
  const next = SCENES[index + 1];
  const Scene: FC = scenes[spec.id];
  const lead = index === 0 || spec.enter === "cut" ? 0 : OVERLAP;
  const tail = !next || next.enter === "cut" ? 0 : OVERLAP;
  return (
    <Sequence name={spec.id} from={spec.from - lead} durationInFrames={spec.duration + lead + tail}>
      <SceneClock lead={lead}>
        <Staged lead={lead} enter={lead ? spec.enter : "cut"} exit={tail ? next!.enter : "cut"} duration={spec.duration}>
          <Scene />
        </Staged>
      </SceneClock>
    </Sequence>
  );
}

export function Film({ soundtrack = true }: { soundtrack?: boolean }) {
  return (
    <AbsoluteFill style={{ background: color.ink }}>
      {SCENES.map((s, i) => <SceneSequence key={s.id} index={i} />)}
      <Dither />
      {soundtrack && <Audio src={staticFile("audio/soundtrack.wav")} />}
    </AbsoluteFill>
  );
}

/** One scene on its own, with the same clock it has inside the film. */
export function SoloScene({ id }: { id: SceneId }) {
  const Scene: FC = scenes[id];
  return (
    <AbsoluteFill style={{ background: color.ink }}>
      <Scene />
      <Dither />
    </AbsoluteFill>
  );
}
