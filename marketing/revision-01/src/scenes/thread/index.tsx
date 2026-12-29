/** The reveal: one line from the AI to the open project, which then draws the product's mark. */
import { AbsoluteFill } from "remotion";
import { Thread } from "../../brand/Brand.tsx";
import { ease, lerp, tween } from "../../design/motion.ts";
import { useSceneFrame } from "../../design/scene.tsx";
import { color, font, shadow } from "../../design/tokens.ts";
import { BUGGY, PROJECT } from "../../story.ts";
import { Backdrop, Code, Icon, Window } from "../../ui/kit.tsx";
import { Reveal } from "../../ui/Type.tsx";
import { CLIENTS, HEADLINE, MARK, PUSH, RETRACT, SHOOT } from "./beats.ts";
import { Dot } from "./Dot.tsx";
import { MarkToWordmark } from "./Lockup.tsx";

const LEFT = "M960 540 L710 540";
const LEFT_BACK = "M710 540 L960 540";
const RIGHT = "M960 540 L1180 540";
const RIGHT_BACK = "M1180 540 L960 540";
const EDITOR = BUGGY.slice(3, 10).map((text, i) => ({ text, n: i + 4 }));
const NAMES = ["ChatGPT", "Claude", "any MCP client"];
/** Where the official mark sits inside the wordmark laid out below (1000 px wide). */
const MARK_CENTRE = { x: 619, y: 540 };

export default function ThreadScene() {
  const frame = useSceneFrame();
  const shoot = tween(frame, SHOOT, 36, 0, 1, ease.swift) * (1 - tween(frame, RETRACT, 26, 0, 1, ease.swift));
  const land = tween(frame, SHOOT + 26, 40);
  const gone = tween(frame, RETRACT, 26, 0, 1, ease.exit);
  const panel = land * (1 - gone);
  const drift = tween(frame, SHOOT, 260, 0, 1, ease.soft);
  const push = tween(frame, PUSH, 44, 0, 1, ease.swift);
  // A request goes right, its answer comes back.
  const pulse = frame > 90 && frame < RETRACT ? ((frame - 90) % 76) / 76 : -1;
  const zoom = lerp(1, 3.6, push);

  return (
    <AbsoluteFill style={{ background: color.ink }}>
      <AbsoluteFill style={{ opacity: tween(frame, 0, 45) }}>
        <Backdrop frame={frame} />
      </AbsoluteFill>

      <AbsoluteFill style={{ transform: `scale(${1 + drift * 0.035})` }}>
        {frame < RETRACT + 30 && (
          <>
            <Thread d={LEFT} progress={shoot} width={4} head={shoot < 1} />
            <Thread d={RIGHT} progress={shoot} width={4} head={shoot < 1} />
            {pulse >= 0 && pulse < 0.5 && (
              <>
                <Thread d={LEFT_BACK} progress={pulse * 2.2} tail={0.3} width={5} stroke="#ffd9c8" />
                <Thread d={RIGHT} progress={pulse * 2.2} tail={0.3} width={5} stroke="#ffd9c8" />
              </>
            )}
            {pulse >= 0.5 && (
              <>
                <Thread d={RIGHT_BACK} progress={(pulse - 0.5) * 2.2} tail={0.3} width={5} stroke="#ffd9c8" />
                <Thread d={LEFT} progress={(pulse - 0.5) * 2.2} tail={0.3} width={5} stroke="#ffd9c8" />
              </>
            )}
          </>
        )}

        {panel > 0 && (
          <>
            <div style={{ position: "absolute", left: 130 - (1 - land) * 80 + gone * 420, top: 420, width: 580, height: 240, borderRadius: 24, background: color.bg, boxShadow: shadow.window, opacity: panel, transform: `scale(${1 - gone * 0.5})`, fontFamily: font.sans, color: color.text }}>
              <div style={{ display: "flex", alignItems: "center", gap: 14, padding: "26px 32px 0", fontSize: 30, fontWeight: 750 }}>
                <Icon name="sparkle" size={30} style={{ color: color.accent }} />
                Your AI
              </div>
              <div style={{ position: "absolute", left: 24, right: 24, bottom: 24, height: 104, borderRadius: 18, background: color.surface1, boxShadow: `0 0 0 1px ${color.lineStrong}`, padding: "20px 24px", fontSize: 24, color: color.text3 }}>
                Ask about your code…
                <span style={{ position: "absolute", right: 16, bottom: 16, width: 52, height: 52, borderRadius: 26, background: color.accentFill, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <Icon name="arrow-up" size={28} style={{ color: "#fff" }} />
                </span>
              </div>
            </div>
            <Window x={1180 + (1 - land) * 80 - gone * 420} y={350} w={620} h={380} title={`${PROJECT} — Visual Studio Code`} icon="code" style={{ opacity: panel, transform: `scale(${1 - gone * 0.5})` }}>
              <div style={{ padding: "26px 0", maskImage: "linear-gradient(90deg, #000 78%, transparent)" }}>
                <Code size={18} lines={EDITOR} />
              </div>
            </Window>
            <div style={{ position: "absolute", left: 130, width: 580, top: 694, display: "flex", justifyContent: "center", gap: 14, fontFamily: font.sans, fontSize: 32, fontWeight: 650, color: color.text2, opacity: 1 - gone }}>
              {NAMES.map((name, i) => {
                const on = tween(frame, CLIENTS[i]!, 26);
                return (
                  <span key={name} style={{ display: "inline-flex", gap: 14, opacity: on, transform: `translateY(${(1 - on) * 20}px)` }}>
                    {i > 0 && <span style={{ color: color.accent }}>·</span>}
                    {name}
                  </span>
                );
              })}
            </div>
          </>
        )}

        {/* The dot holds the centre until the mark's own dot takes over. */}
        {frame < MARK.lead && <Dot r={8 + Math.sin(Math.min(1, Math.max(0, (frame - SHOOT) / 24)) * Math.PI) * 6} />}
      </AbsoluteFill>

      {frame >= HEADLINE && frame < RETRACT + 30 && (
        <div style={{ position: "absolute", left: 360, width: 1200, top: 110 }}>
          <Reveal text="Connect your AI to the project you have open." frame={frame} start={HEADLINE} out={RETRACT - 14} stagger={4} size={88} />
        </div>
      )}

      {frame >= MARK.lead && (
        <AbsoluteFill style={{ transformOrigin: `${MARK_CENTRE.x}px ${MARK_CENTRE.y}px`, transform: `translate(${(960 - MARK_CENTRE.x) * push}px, 0) scale(${zoom * (1 + tween(frame, MARK.draw, PUSH - MARK.draw, 0, 0.03, ease.soft))})` }}>
          <MarkToWordmark frame={frame} timing={MARK} size={440} cy={540} wordWidth={1000} wordCy={540} />
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
}
