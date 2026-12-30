/** The hook: you, copy-pasting between a chat and an editor, until everything stops. */
import type { ReactNode } from "react";
import { AbsoluteFill } from "remotion";
import { ease, lerp, rand, springAt, tween } from "../../design/motion.ts";
import { useSceneFrame } from "../../design/scene.tsx";
import { color, font, shadow } from "../../design/tokens.ts";
import { BUGGY, FAILURE, FILE, TEST_NAME } from "../../story.ts";
import { Backdrop, Code, Icon, Keycap, Window } from "../../ui/kit.tsx";
import { display, Reveal } from "../../ui/Type.tsx";
import { Dot } from "../thread/Dot.tsx";
import { FREEZE, HITS, STORM } from "./beats.ts";

const SELECTION = BUGGY.slice(3, 13).map((text, i) => ({ text, n: i + 4 }));
const FRAGMENTS = [
  [BUGGY[5]!],
  [BUGGY[7]!],
  [BUGGY[3]!],
  [BUGGY[8]!, BUGGY[9]!],
  [BUGGY[0]!],
  [BUGGY[4]!, BUGGY[5]!],
  [BUGGY[9]!],
  [BUGGY[1]!],
].map((lines) => lines.map((l) => ({ text: l.trim() })));

/** How far a key is down around `frame`. */
function pressAt(frame: number): number {
  let p = 0;
  for (const h of HITS) p = Math.max(p, tween(frame, h.f - 3, 3, 0, 1, ease.exit) - tween(frame, h.f + 5, 10));
  return p;
}

/** Decaying jolt after each slam. */
function shakeAt(frame: number): number {
  let s = 0;
  HITS.forEach((h, i) => {
    const t = frame - h.f;
    if (t >= 0 && t < 24) s += Math.sin(t * 1.9) * Math.exp(-t / 5) * (9 + i * 2);
  });
  return s;
}

function Bubble({ at, frame, mine, children }: { at: number; frame: number; mine?: boolean; children: ReactNode }) {
  const s = springAt(frame, at, "pop");
  if (s === 0) return null;
  return (
    <div style={{ alignSelf: mine ? "flex-end" : "flex-start", maxWidth: 560, padding: "14px 20px", borderRadius: 18, background: mine ? color.accentSoft : color.surface2, fontSize: 21, fontWeight: 500, opacity: Math.min(1, s * 2), transform: `scale(${0.85 + 0.15 * s})`, transformOrigin: mine ? "100% 50%" : "0 50%" }}>
      {children}
    </div>
  );
}

function ErrorCard({ size = 22 }: { size?: number }) {
  return (
    <div style={{ padding: `${size * 0.8}px ${size}px`, borderRadius: 14, background: "#2b1f1d", boxShadow: `0 0 0 1.5px ${color.danger}, 0 24px 60px rgba(0,0,0,0.5)`, fontFamily: font.mono, fontSize: size, color: color.text, whiteSpace: "nowrap" }}>
      <div style={{ color: color.danger, fontWeight: 700 }}>✖ {TEST_NAME}</div>
      <div style={{ color: color.text2, marginTop: 8 }}>{FAILURE}</div>
    </div>
  );
}

function Card({ children, x, y, rot, scale, opacity = 1 }: { children: ReactNode; x: number; y: number; rot: number; scale: number; opacity?: number }) {
  return (
    <div style={{ position: "absolute", left: x, top: y, opacity, transform: `translate(-50%, -50%) rotate(${rot}deg) scale(${scale})` }}>{children}</div>
  );
}

function Snippet({ lines, hot }: { lines: readonly { text: string }[]; hot: boolean }) {
  return (
    <div style={{ padding: "10px 22px 10px 0", borderRadius: 12, background: color.surface2, boxShadow: hot ? `0 0 0 1.5px ${color.accent}, ${shadow.float}` : shadow.float, color: color.text }}>
      <Code lines={lines} size={22} style={{ marginLeft: -62 }} />
    </div>
  );
}

/** Snippet `i` of the storm at time `t`: flung from one window towards the other and left lying where it lands. */
function StormCard({ i, t }: { i: number; t: number }) {
  const age = t - STORM[i]!;
  if (age < 0) return null;
  const fromEditor = i % 2 === 0;
  const p = tween(age, 0, 26, 0, 1, ease.settle);
  const x0 = fromEditor ? 1360 : 420;
  const x1 = 960 + (rand(i + 3) - 0.5) * 1900;
  const y1 = 80 + rand(i + 17) * 920;
  const x = lerp(x0, x1, p);
  const y = lerp(540, y1, p) - Math.sin(Math.PI * p) * (60 + rand(i + 5) * 140);
  const scale = lerp(0.5, 0.62 + rand(i + 9) * 0.6, p);
  const rot = (rand(i + 11) - 0.5) * 22 + (1 - p) * (fromEditor ? -18 : 18);
  return (
    <Card x={x} y={y} rot={rot} scale={scale} opacity={Math.min(1, age / 4)}>
      {i % 5 === 3 ? <ErrorCard size={20} /> : <Snippet lines={FRAGMENTS[i % FRAGMENTS.length]!} hot={age < 14} />}
    </Card>
  );
}

export default function Middleware() {
  const frame = useSceneFrame();
  const t = Math.min(frame, FREEZE);
  const drain = tween(frame, 306, 22, 0, 1, ease.soft);
  const collapse = tween(frame, 420, 22, 0, 1, ease.exit);
  const press = pressAt(t);
  const hit = [...HITS].reverse().find((h) => t >= h.f - 10) ?? HITS[0]!;
  const word = [...HITS].reverse().find((h) => t >= h.f);
  const wordIn = word ? tween(t, word.f, 12) : 0;
  const slam = tween(t, 0, 12, 0, 1, ease.exit);
  const jolt = shakeAt(t);
  const zoom = 1 + tween(t, 0, FREEZE, 0, 0.09, ease.soft);
  const lift = tween(t, 20, 62, 0, 1, ease.swift);
  const fly = tween(t, 114, 46, 0, 1, ease.swift);
  const selected = tween(t, 12, 8);

  return (
    <AbsoluteFill style={{ background: color.ink }}>
      {drain < 1 && (
        <AbsoluteFill style={{ opacity: 1 - drain, filter: drain > 0 ? `saturate(${1 - drain})` : undefined }}>
          <Backdrop frame={t} />
          <AbsoluteFill style={{ transform: `translate(${jolt * 0.4}px, ${jolt}px) scale(${zoom + drain * 0.03})` }}>
            <AbsoluteFill style={{ opacity: 0.92 }}>
              <Window x={80} y={130} w={700} h={820} title="AI chat" icon="comment-discussion">
                <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 16, height: "100%", padding: "24px 26px 112px", boxSizing: "border-box" }}>
                  <Bubble at={2} frame={t}>Paste the code you mean.</Bubble>
                  <Bubble at={89} frame={t} mine>
                    <Code lines={FRAGMENTS[5]!} size={18} style={{ marginLeft: -52 }} />
                  </Bubble>
                  <Bubble at={104} frame={t}>Can you paste the error too?</Bubble>
                  <Bubble at={170} frame={t} mine>{FAILURE}</Bubble>
                  <Bubble at={208} frame={t}>And the whole file?</Bubble>
                  <Bubble at={248} frame={t}>Which version is this?</Bubble>
                  <Bubble at={270} frame={t}>Paste it once more?</Bubble>
                </div>
                <div style={{ position: "absolute", left: 26, right: 26, bottom: 24, height: 68, borderRadius: 18, background: color.surface1, boxShadow: `0 0 0 1px ${color.lineStrong}`, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 22px", fontSize: 20, color: color.text3 }}>
                  Message…
                  <Icon name="send" size={22} />
                </div>
              </Window>
              <Window x={840} y={130} w={1000} h={820} title={`${FILE} — checkout`} icon="code">
                <div style={{ padding: "34px 0" }}>
                  <Code size={18} lines={SELECTION.map((l) => ({ ...l, mark: selected > 0 ? ("hit" as const) : undefined, strength: selected }))} />
                </div>
              </Window>
            </AbsoluteFill>

            {t >= 20 && t < 87 && (
              <Card x={lerp(1330, 430, lift)} y={lerp(380, 650, lift) - Math.sin(Math.PI * lift) * 230} rot={-Math.sin(Math.PI * lift) * 9} scale={lerp(1, 0.55, lift)} opacity={tween(t, 20, 5)}>
                <Snippet lines={FRAGMENTS[5]!.concat(FRAGMENTS[1]!)} hot />
              </Card>
            )}
            {t >= 112 && (
              <Card x={lerp(400, 1420, fly)} y={lerp(640, 800, fly) - Math.sin(Math.PI * fly) * 200} rot={Math.sin(Math.PI * fly) * 8} scale={lerp(0.6, 1, fly)} opacity={tween(t, 112, 6)}>
                <ErrorCard />
              </Card>
            )}
            {STORM.map((_, i) => <StormCard key={i} i={i} t={t} />)}
          </AbsoluteFill>

          <AbsoluteFill style={{ background: "radial-gradient(720px 440px at 50% 56%, rgba(12,11,10,0.82), rgba(12,11,10,0.3) 70%, transparent)" }} />

          <AbsoluteFill style={{ transform: `translate(${jolt * 0.6}px, ${jolt * 1.4}px)` }}>
            <div style={{ position: "absolute", left: 0, right: 0, top: 270, display: "flex", justifyContent: "center", alignItems: "center", gap: 36, transform: `scale(${lerp(1.9, 1, slam) - press * 0.04})` }}>
              <Keycap label="Ctrl" theme="light" w={340} h={250} press={press} style={{ filter: `drop-shadow(0 0 ${press * 46}px rgba(217,119,87,0.9))` }} />
              <span style={{ fontFamily: font.sans, fontSize: 80, fontWeight: 600, color: color.text }}>+</span>
              <Keycap label={hit.key} theme="light" w={260} h={250} press={press} style={{ filter: `drop-shadow(0 0 ${press * 46}px rgba(217,119,87,0.9))` }} />
            </div>
            {word && (
              <div style={{ ...display, position: "absolute", left: 0, right: 0, top: 640, textAlign: "center", fontSize: 176, transform: `scale(${1.28 - 0.28 * wordIn})`, opacity: Math.min(1, wordIn * 3), textShadow: "0 12px 40px rgba(0,0,0,0.7)" }}>
                {word.word}
              </div>
            )}
          </AbsoluteFill>
        </AbsoluteFill>
      )}

      {frame >= 322 && collapse < 1 && (
        <AbsoluteFill style={{ justifyContent: "center", transform: `scale(${(1 + tween(frame, 320, 100, 0, 0.04, ease.soft)) * (1 - collapse)})`, opacity: 1 - collapse * collapse }}>
          <Reveal text="You are the middleware." frame={frame} start={326} stagger={6} size={138} accent={["middleware."]} />
        </AbsoluteFill>
      )}
      {frame >= 432 && <Dot r={8 * (frame >= 449 ? 1 : springAt(frame, 432, "snappy"))} />}
    </AbsoluteFill>
  );
}
