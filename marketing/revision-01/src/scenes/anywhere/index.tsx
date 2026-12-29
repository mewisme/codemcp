/** Breadth, on the beat: four hard cuts of two beats each, one system on the thread. */
import type { FC } from "react";
import { AbsoluteFill } from "remotion";
import { useSceneFrame } from "../../design/scene.tsx";
import { ease, tween } from "../../design/motion.ts";
import { Backdrop } from "../../ui/kit.tsx";
import { BAR } from "../../timeline/timeline.ts";
import { Context, Heading, Hosts, OneWorkspace, Tunnels } from "./moments.tsx";

const SHOT = BAR / 2;

const SHOTS: readonly { title: string; note: string; size?: number; Diagram: FC<{ t: number }> }[] = [
  { title: "Local · WSL · Remote", note: "Runs where your project lives.", Diagram: Hosts },
  { title: "OpenAI Tunnel · Cloudflare · OAuth", note: "Connect hosted clients, with your consent.", size: 92, Diagram: Tunnels },
  { title: "Browser · Memory · Skills", note: "More than files: context the model can use.", Diagram: Context },
  { title: "One workspace at a time.", note: "Stale calls fail. They are never re-routed.", Diagram: OneWorkspace },
];

export default function Anywhere() {
  const frame = useSceneFrame();
  const index = Math.min(SHOTS.length - 1, Math.max(0, Math.floor(frame / SHOT)));
  const t = frame - index * SHOT;
  const { title, note, size, Diagram } = SHOTS[index]!;
  // Each cut lands with a short punch-in, then keeps drifting.
  const zoom = 1.07 - tween(t, 0, 22, 0, 0.07) + tween(t, 22, SHOT - 22, 0, 0.012, ease.soft);
  return (
    <AbsoluteFill>
      <Backdrop frame={frame} />
      <AbsoluteFill key={index} style={{ transform: `scale(${zoom})` }}>
        <Diagram t={t} />
        <Heading t={t} text={title} note={note} size={size} />
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
