/** The signature: the line draws the mark once, slowly, and the film ends on the words to remember. */
import { AbsoluteFill } from "remotion";
import { ease, tween } from "../../design/motion.ts";
import { useSceneFrame } from "../../design/scene.tsx";
import { color, font } from "../../design/tokens.ts";
import { Backdrop } from "../../ui/kit.tsx";
import { Reveal } from "../../ui/Type.tsx";
import { MarkToWordmark } from "../thread/Lockup.tsx";
import { FOOT, KEEP, LET, MARK } from "./beats.ts";

export default function Lockup() {
  const frame = useSceneFrame();
  // While the line draws, the camera is close and pulls gently back; afterwards it creeps in.
  const drawZoom = 1.14 - tween(frame, 0, MARK.move, 0, 0.14, ease.soft);
  const hold = tween(frame, MARK.move, 600 - MARK.move, 0, 0.025, ease.soft);
  const foot = tween(frame, FOOT, 44);
  return (
    <AbsoluteFill style={{ background: color.ink }}>
      <Backdrop frame={frame} glow={0.6 + tween(frame, MARK.done, 90, 0, 0.4)} />
      <AbsoluteFill style={{ transform: `scale(${drawZoom + hold})` }}>
        <MarkToWordmark frame={frame} timing={MARK} size={560} cy={540} wordWidth={840} wordCy={360} />
        <div style={{ position: "absolute", left: 0, right: 0, top: 560, display: "flex", justifyContent: "center", gap: 30 }}>
          <Reveal text="Let AI in." frame={frame} start={LET} stagger={7} size={104} />
          <Reveal text="Keep the keys." frame={frame} start={KEEP} stagger={7} size={104} accent={["keys."]} />
        </div>
        <div style={{ position: "absolute", left: 960 - 40 * foot, width: 80 * foot, top: 752, height: 3, borderRadius: 2, background: color.accent }} />
        <div style={{ position: "absolute", left: 0, right: 0, top: 796, textAlign: "center", fontFamily: font.sans, fontSize: 36, fontWeight: 600, color: color.text2, opacity: foot, transform: `translateY(${(1 - foot) * 24}px)` }}>
          Free and open source · VS Marketplace &amp; Open VSX
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
