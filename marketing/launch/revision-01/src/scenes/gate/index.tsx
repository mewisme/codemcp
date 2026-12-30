/**
 * Scene 6, the gate: the call stops dead, the world turns cream, a person decides, the gate opens and the dark returns.
 */
import { AbsoluteFill } from "remotion";
import { Thread } from "../../brand/Brand.tsx";
import { useSceneFrame } from "../../design/scene.tsx";
import { ease, lerp, springAt, tween } from "../../design/motion.ts";
import { color, font } from "../../design/tokens.ts";
import { Backdrop, Icon, ToolChip } from "../../ui/kit.tsx";
import { Reveal } from "../../ui/Type.tsx";
import { ApprovalPage, PAGE_H, PAGE_W } from "./ApprovalPage.tsx";
import { MODES } from "./data.ts";
import { Phone, PHONE_W, TAP, Touch } from "./Phone.tsx";

/** Frame at which the call hits the gate. */
const STOP = 40;
/** Screen x of the gate while it blocks. */
const GATE_X = 1310;
/** The page at rest (1:1). */
const PAGE = { x: (1920 - PAGE_W) / 2, y: (1080 - PAGE_H) / 2 };
const OPEN_AT = 642;

/** The gate: two halves of one bar that part when the answer is Allow. */
function Gate({ x, open, hit, dark, opacity = 1 }: { x: number; open: number; hit: number; dark: boolean; opacity?: number }) {
  const h = 320;
  const bar = dark ? color.accent : color.accentFill;
  return (
    <div style={{ position: "absolute", left: x - 7, top: 540 - h, width: 14, height: h * 2, opacity }}>
      {[0, 1].map((i) => (
        <div key={i} style={{ position: "absolute", left: 0, width: 14, height: h - 4, top: i === 0 ? -open * 420 : h + 4 + open * 420, borderRadius: 8, background: bar, boxShadow: `0 0 ${20 + hit * 60}px ${dark ? "rgba(217,119,87,0.75)" : "rgba(169,70,38,0.45)"}` }} />
      ))}
    </div>
  );
}

/** Where the thread ends and where the gate stands. */
function layout(f: number): { gate: number; head: number } {
  const run = tween(f, -14, STOP + 14, 0, 1, (t) => t * t);
  const gate = lerp(2150, GATE_X, tween(f, -14, STOP + 14, 0, 1, ease.soft));
  return { gate, head: Math.min(gate - 9, lerp(120, GATE_X - 9, run)) };
}

/** The thread, its waiting chip and the gate, in either world. `after` is used once the page has taken the gate's place. */
function World({ f, dark }: { f: number; dark: boolean }) {
  const { gate, head } = layout(f);
  const bump = f >= STOP ? Math.sin(Math.min(1, (f - STOP) / 14) * Math.PI) * 7 * (1 - tween(f, STOP, 16)) : 0;
  const chipX = head - 440 - bump;
  const flare = f >= STOP ? 1 - tween(f, STOP, 40) : 0;
  const ring = tween(f, STOP, 36);
  return (
    <AbsoluteFill>
      <Thread d={`M -60 540 L ${Math.max(0, head - bump)} 540`} progress={1} width={6} head={false} />
      <div style={{ position: "absolute", left: head - 13 - bump, top: 527, width: 26, height: 26, borderRadius: 20, background: "#fff1ea", boxShadow: `0 0 0 6px ${color.accent}, 0 0 40px 10px rgba(217,119,87,0.6)` }} />
      {f >= STOP && ring < 1 && <div style={{ position: "absolute", left: GATE_X - 120, top: 420, width: 240, height: 240, borderRadius: 140, border: `3px solid ${color.accent}`, transform: `scale(${0.2 + ring})`, opacity: (1 - ring) * 0.8 }} />}
      <Gate x={gate} open={0} hit={flare} dark={dark} />
      <div style={{ position: "absolute", left: chipX, top: 578 }}>
        <ToolChip tool="edit_file" detail={f >= STOP ? "waiting for you" : "charge.ts"} state={f >= STOP ? "waiting" : "running"} size={28} />
      </div>
    </AbsoluteFill>
  );
}

/** Content of the page shown inside a rectangle that grows out of the gate (t 0 → 1) and can close back into it. */
function PageCard({ t, rect, children }: { t: number; rect: { x: number; y: number; w: number; h: number }; children: React.ReactNode }) {
  return (
    <div style={{ position: "absolute", left: rect.x, top: rect.y, width: rect.w, height: rect.h, borderRadius: lerp(7, 22, t), overflow: "hidden", background: t < 0.04 ? color.accentFill : "#fefdf8", boxShadow: `0 40px 100px rgba(61,57,41,${0.22 * t}), 0 0 0 1px rgba(61,57,41,${0.14 * t})` }}>
      <div style={{ position: "absolute", left: (rect.w - PAGE_W) / 2, top: (rect.h - PAGE_H) / 2, width: PAGE_W, height: PAGE_H, transform: `scale(${rect.w / PAGE_W})`, opacity: tween(t * 100, 25, 60, 0, 1, ease.soft) }}>{children}</div>
    </div>
  );
}

export default function GateScene() {
  const f = useSceneFrame();

  /* Cream floods from the stop, dark floods back from the open gate. */
  const creamR = tween(f, 72, 66, 0, 2300, ease.swift);
  const darkR = tween(f, OPEN_AT + 14, 66, 0, 2300, ease.swift);

  /* The gate becomes the page, then the page becomes the gate again. */
  const grow = tween(f, 196, 52, 0, 1, ease.swift);
  const shut = tween(f, 604, 36, 0, 1, ease.swift);
  const open = grow * (1 - shut);

  /* Camera over the page: into the request, down to the buttons, back out. Values: focus point and zoom. */
  const toCode = tween(f, 262, 40, 0, 1, ease.swift);
  const toFoot = tween(f, 344, 36, 0, 1, ease.swift);
  const back = tween(f, 404, 44, 0, 1, ease.swift);
  const zoom = 1 + 0.4 * toCode - 0.04 * toFoot - 0.36 * back;
  const focusY = lerp(lerp(lerp(540, 420, toCode), 780, toFoot), 540, back);

  /* Make room for the phone; all of it unwinds as the page closes back into the gate. */
  const aside = tween(f, 468, 46, 0, 1, ease.swift) * (1 - shut);
  const pageScale = lerp(1, 0.66, aside);
  const pageCx = lerp(960, 560, aside);
  const pageCy = lerp(540 - 46 * back * (1 - shut), 612, aside);

  const baseRect = {
    x: lerp(GATE_X - 7, PAGE.x, open),
    y: lerp(540 - 320, PAGE.y, open),
    w: lerp(14, PAGE_W, open),
    h: lerp(640, PAGE_H, open),
  };

  const modes = tween(f, 430, 28) * (1 - tween(f, 466, 16));
  const phoneIn = tween(f, 466, 44, 0, 1, ease.swift);
  const phoneOut = tween(f, 606, 28, 0, 1, ease.exit);
  const secondsLeft = 280 - Math.max(0, Math.floor((f - 250) / 60));

  /* The open gate: parts, the thread surges through. */
  const part = tween(f, OPEN_AT, 24, 0, 1, ease.exit);
  const surge = tween(f, OPEN_AT + 6, 100, 0, 1, ease.swift);
  const surgeHead = lerp(GATE_X - 9, 2500, surge);
  const hit = tween(f, TAP, 40);
  const threadIn = tween(f, 196, 52, 0, 1, ease.swift);
  const threadEnd = lerp(GATE_X - 9, PAGE.x, threadIn);
  const releaseHead = shut > 0 ? lerp(PAGE.x, GATE_X - 9, shut) : threadEnd;

  const headline = f >= 90 && f < 230;

  return (
    <AbsoluteFill style={{ fontFamily: font.sans, overflow: "hidden" }}>
      <Backdrop frame={Math.min(f, STOP)} />
      {f < 196 && <World f={f} dark />}

      {/* Cream world */}
      {creamR > 0 && darkR < 2300 && (
        <AbsoluteFill style={{ clipPath: `circle(${creamR}px at ${GATE_X}px 540px)` }}>
          <Backdrop frame={Math.min(f, STOP)} theme="light" />
          {f < 196 && <World f={f} dark={false} />}
          {f >= 196 && (
            <>
              {f < OPEN_AT && (
                <>
                  <Thread d={`M -60 540 L ${Math.max(0, releaseHead)} 540`} progress={1} width={6} head={false} stroke={color.accent} opacity={1 - aside} />
                </>
              )}
              <div style={{ position: "absolute", inset: 0, transformOrigin: "960px 540px", transform: `translate(${pageCx - 960}px, ${pageCy - 540}px) scale(${pageScale})` }}>
                <div style={{ position: "absolute", inset: 0, transformOrigin: "0 0", transform: `translate(960px, 540px) scale(${zoom}) translate(-960px, ${-(shut > 0 ? 540 : focusY)}px)` }}>
                  {f < OPEN_AT && (
                    <PageCard t={open} rect={baseRect}>
                      <ApprovalPage
                        state={{
                          scroll: 0,
                          oldHit: tween(f, 300, 20),
                          newHit: tween(f, 314, 20),
                          focus: tween(f, 364, 18) * (1 + 0.5 * Math.sin(Math.PI * tween(f, 374, 34, 0, 1, ease.soft))),
                          secondsLeft,
                        }}
                      />
                    </PageCard>
                  )}
                </div>
              </div>

              {/* Permission modes */}
              {modes > 0.01 && (
                <div style={{ position: "absolute", left: 0, right: 0, top: 950, display: "flex", justifyContent: "center", alignItems: "center", gap: 12, opacity: modes, transform: `translateY(${(1 - tween(f, 430, 28)) * 40}px)` }}>
                  <span style={{ fontSize: 22, fontWeight: 700, color: color.creamText3, marginRight: 14 }}>Permission mode</span>
                  {MODES.map((m, i) => {
                    const on = i === 1 ? tween(f, 452, 18) : 0;
                    const at = tween(f, 432 + i * 4, 22);
                    return (
                      <span key={m} style={{ padding: "14px 24px", borderRadius: 40, fontSize: 23, fontWeight: 700, whiteSpace: "nowrap", opacity: at, transform: `translateY(${(1 - at) * 18}px)`, color: on > 0.5 ? "#fff" : color.creamText2, background: on > 0.5 ? color.accentFill : "#fff", boxShadow: `0 0 0 1px ${color.creamLine}`, scale: String(1 + 0.06 * Math.sin(Math.PI * on)) }}>
                        {m}
                      </span>
                    );
                  })}
                </div>
              )}

              {/* Phone */}
              {phoneIn > 0 && phoneOut < 1 && (
                <div style={{ position: "absolute", left: 1270, top: 94 + (1 - phoneIn) * 1100 + phoneOut * 1100, width: PHONE_W, transform: `rotate(${lerp(9, 0, phoneIn) - phoneOut * 5}deg)` }}>
                  <Phone frame={f} />
                  <Touch frame={f} />
                </div>
              )}
              {f >= 490 && f < 640 && (
                <div style={{ position: "absolute", left: 170, top: 130 }}>
                  <Reveal text="Or from your phone." frame={f} start={496} out={608} size={92} align="left" style={{ color: color.creamText }} />
                  <div style={{ marginTop: 18, fontSize: 26, fontWeight: 650, color: color.creamText3, opacity: tween(f, 516, 20) * (1 - tween(f, 606, 14)), display: "flex", alignItems: "center", gap: 12 }}>
                    <Icon name="device-mobile" size={26} />Telegram, opt-in
                  </div>
                </div>
              )}
              {/* The answer lands: one ring out from the button. */}
              {f >= TAP && hit < 1 && <div style={{ position: "absolute", left: 1399 - 800, top: 846 - 800, width: 1600, height: 1600, borderRadius: 800, border: `${lerp(14, 2, hit)}px solid ${color.accent}`, transform: `scale(${0.05 + hit})`, opacity: (1 - hit) * 0.7 }} />}
            </>
          )}
        </AbsoluteFill>
      )}

      {headline && (
        <div style={{ position: "absolute", left: 140, top: 176 }}>
          <Reveal text="Nothing changes" frame={f} start={100} out={178} size={128} align="left" stagger={6} style={{ color: color.creamText }} />
          <Reveal text="until you say so." frame={f} start={116} out={182} size={128} align="left" stagger={6} accent={["you"]} style={{ color: color.creamText }} />
        </div>
      )}

      {/* The gate opens: cream first, then the dark floods back through it. */}
      {f >= OPEN_AT && (
        <>
          {darkR > 0 && (
            <AbsoluteFill style={{ clipPath: `circle(${darkR}px at ${GATE_X}px 540px)` }}>
              <Backdrop frame={STOP + f - OPEN_AT} />
            </AbsoluteFill>
          )}
          <Thread d={`M -60 540 L ${surgeHead} 540`} progress={1} width={6} head={false} />
          {surge < 1 && <div style={{ position: "absolute", left: surgeHead - 13, top: 527, width: 26, height: 26, borderRadius: 20, background: "#fff1ea", boxShadow: `0 0 0 6px ${color.accent}, 0 0 40px 10px rgba(217,119,87,0.6)` }} />}
          <Gate x={GATE_X} open={part} hit={1 - part} dark={darkR > 1100} opacity={1 - tween(f, OPEN_AT + 26, 16)} />
          <div style={{ position: "absolute", left: lerp(GATE_X - 440, 2100, surge), top: 578, transform: `scale(${1 + 0.04 * springAt(f, OPEN_AT + 8, "pop")})` }}>
            <ToolChip tool="edit_file" detail="allowed once" state="done" size={28} />
          </div>
        </>
      )}
    </AbsoluteFill>
  );
}
