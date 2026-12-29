/** Macro on the composer: the question types, is sent, condenses into the thread's head and leaves to the right. */
import { AbsoluteFill } from "remotion";
import { Camera, cameraAt } from "../../design/camera.tsx";
import { ease, lerp, springAt, tween } from "../../design/motion.ts";
import { useSceneFrame } from "../../design/scene.tsx";
import { color, font, shadow } from "../../design/tokens.ts";
import { Backdrop, Cursor, Icon } from "../../ui/kit.tsx";
import { CONDENSE, KEYS_1, KEYS_2, LEAVE, LINE_1, LINE_2, SEND } from "./timing.ts";

const BOX = { x: 210, y: 400, w: 1500, h: 370 };
const SEND_AT = { x: BOX.x + BOX.w - 84, y: BOX.y + BOX.h - 72 };
const BUBBLE = { w: 1430, h: 134, y: 262 };

function Composer({ f }: { f: number }) {
  const sent = f >= SEND + 2;
  const n1 = KEYS_1.filter((k) => k <= f).length;
  const n2 = KEYS_2.filter((k) => k <= f).length;
  const second = n2 > 0 || f >= KEYS_2[0]! - 8;
  const typing = (f >= KEYS_1[0]! && f <= KEYS_1.at(-1)!) || (f >= KEYS_2[0]! && f <= KEYS_2.at(-1)!);
  const blink = typing || Math.floor((f + 60) / 30) % 2 === 0;
  const caret = <span style={{ display: "inline-block", width: 4, height: 70, marginLeft: 4, verticalAlign: "-12px", background: color.accent, opacity: blink ? 1 : 0 }} />;
  const press = tween(f, SEND - 4, 16, 0, 1, ease.soft);
  const ready = n2 > 0 || n1 > 0;
  return (
    <div style={{ position: "absolute", left: BOX.x, top: BOX.y, width: BOX.w, height: BOX.h, borderRadius: 44, background: color.surface1, boxShadow: shadow.window }}>
      <div style={{ position: "absolute", left: 60, top: 46, fontFamily: font.sans, fontWeight: 600, fontSize: 70, lineHeight: "94px", letterSpacing: "-0.025em", color: color.text, whiteSpace: "pre" }}>
        {sent || n1 === 0 ? (
          <div>
            {!sent && caret}
            <span style={{ color: color.textDim, marginLeft: sent ? 0 : 6 }}>{sent ? "Reply…" : "Ask about your project…"}</span>
          </div>
        ) : (
          <>
            <div>{LINE_1.slice(0, n1)}{!second && caret}</div>
            {second && <div>{LINE_2.slice(0, n2)}{caret}</div>}
          </>
        )}
      </div>
      <div style={{ position: "absolute", left: 46, bottom: 40, display: "flex", gap: 16, alignItems: "center" }}>
        <div style={{ width: 64, height: 64, borderRadius: 32, display: "flex", alignItems: "center", justifyContent: "center", boxShadow: `inset 0 0 0 1.5px ${color.lineStrong}`, color: color.text2 }}>
          <Icon name="add" size={30} />
        </div>
        <div style={{ height: 64, borderRadius: 32, padding: "0 28px", display: "flex", alignItems: "center", gap: 14, boxShadow: `inset 0 0 0 1.5px ${color.lineStrong}`, fontFamily: font.sans, fontWeight: 650, fontSize: 26, color: color.text2 }}>
          <span style={{ width: 12, height: 12, borderRadius: 6, background: color.success }} />
          CodeMCP
          <span style={{ color: color.text3, fontWeight: 500 }}>checkout</span>
        </div>
      </div>
      <div style={{ position: "absolute", left: BOX.w - 128, top: BOX.h - 116, width: 88, height: 88, borderRadius: 44, background: ready && !sent ? color.accent : color.elevated, color: ready && !sent ? "#1b0d07" : color.textDim, display: "flex", alignItems: "center", justifyContent: "center", transform: `scale(${1 - Math.sin(Math.PI * press) * 0.14})` }}>
        <Icon name="arrow-up" size={46} />
      </div>
    </div>
  );
}

/** The sent message: rises out of the composer, holds, then folds into one bright point. */
function Message({ f }: { f: number }) {
  if (f < SEND + 2 || f >= LEAVE) return null;
  const rise = springAt(f, SEND + 2, "heavy");
  const fold = tween(f, CONDENSE, LEAVE - CONDENSE - 6, 0, 1, ease.swift);
  const w = lerp(BUBBLE.w, 28, fold);
  const h = lerp(BUBBLE.h, 28, fold);
  const cy = lerp(lerp(BOX.y + 108, BUBBLE.y, rise), 540, fold);
  const text = 1 - tween(f, CONDENSE, 16, 0, 1, ease.soft);
  const hot = tween(f, CONDENSE + 6, 24);
  return (
    <div style={{ position: "absolute", left: 960 - w / 2, top: cy - h / 2, width: w, height: h, borderRadius: lerp(44, 14, fold), overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", background: color.elevated, boxShadow: `0 0 0 1.5px ${color.lineStrong}, 0 0 ${60 * hot}px ${color.accent}, 0 24px 60px rgba(0,0,0,0.45)` }}>
      <div style={{ position: "absolute", inset: 0, background: color.accent, opacity: hot }} />
      <span style={{ position: "relative", opacity: text, whiteSpace: "nowrap", fontFamily: font.sans, fontWeight: 600, fontSize: 56, letterSpacing: "-0.025em", color: color.text }}>
        {LINE_1} {LINE_2}
      </span>
    </div>
  );
}

/** Screen-space head and trail: it must reach the right edge at y = 540, where the next scene picks it up. */
function Departure({ f }: { f: number }) {
  if (f < LEAVE) return null;
  const run = tween(f, LEAVE, 32, 0, 1, ease.exit);
  const head = lerp(960, 2040, run);
  const tail = lerp(960, 780, tween(f, LEAVE, 20));
  return (
    <svg width={1920} height={1080} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
      <defs>
        <linearGradient id="ask-trail" gradientUnits="userSpaceOnUse" x1={tail} y1={540} x2={Math.min(head, 1500)} y2={540}>
          <stop offset="0" stopColor={color.accent} stopOpacity="0" />
          <stop offset="1" stopColor={color.accent} />
        </linearGradient>
      </defs>
      <path d={`M ${tail} 540 L ${head} 540.01`} stroke="url(#ask-trail)" strokeWidth={8} strokeLinecap="round" fill="none" />
      <circle cx={head} cy={540} r={28} fill={color.accent} opacity={0.22} />
      <circle cx={head} cy={540} r={13} fill="#fff1ea" />
    </svg>
  );
}

export default function Ask() {
  const f = useSceneFrame();
  const camera = cameraAt(f, [
    { f: -14, x: 900, y: 545, z: 1.17, rx: 9, ry: -9 },
    { f: 70, x: 945, z: 1.14, rx: 5, ry: -5 },
    { f: SEND - 10, x: 960, y: 560, z: 1.06, rx: 0, ry: 0 },
    { f: SEND + 40, y: 540, z: 1.02 },
    { f: LEAVE, z: 1.06 },
    { f: 314, x: 1500, z: 1 },
  ]);
  const away = tween(f, CONDENSE, 40, 0, 1, ease.swift);
  const enterPointer = tween(f, SEND - 42, 36, 0, 1, ease.swift);
  const leavePointer = tween(f, SEND + 14, 30, 0, 1, ease.exit);
  return (
    <AbsoluteFill>
      <Backdrop frame={f} />
      <Camera state={camera}>
        <div style={{ position: "absolute", inset: 0, opacity: 1 - away, transform: `translateY(${away * 60}px)` }}>
          <div style={{ position: "absolute", left: BOX.x + 20, top: BOX.y - 76, display: "flex", alignItems: "center", gap: 16, fontFamily: font.sans, fontWeight: 700, fontSize: 34, color: color.text2, opacity: 1 - tween(f, SEND, 14) }}>
            <Icon name="sparkle" size={34} style={{ color: color.accent }} />
            Your AI
          </div>
          <Composer f={f} />
          {f >= SEND - 42 && f < SEND + 44 && (
            <Cursor
              x={lerp(1830, SEND_AT.x + 8, enterPointer) + leavePointer * 120}
              y={lerp(1000, SEND_AT.y + 8, enterPointer) + leavePointer * 190}
              press={tween(f, SEND - 3, 22, 0, 1, ease.soft)}
              scale={1.7}
            />
          )}
        </div>
        <Message f={f} />
      </Camera>
      <Departure f={f} />
    </AbsoluteFill>
  );
}
