/** The four beats of breadth. Each takes `t`, its own frame (0 = the cut). */
import type { CSSProperties, ReactNode } from "react";
import { color, font, shadow } from "../../design/tokens.ts";
import { ease, lerp, springAt, tween } from "../../design/motion.ts";
import { Thread } from "../../brand/Brand.tsx";
import { Icon, Window } from "../../ui/kit.tsx";
import type { IconName } from "../../ui/icons.gen.ts";
import { Reveal } from "../../ui/Type.tsx";
import { PROJECT } from "../../story.ts";

export function Heading({ t, text, note, size = 118 }: { t: number; text: string; note: string; size?: number }) {
  return (
    <div style={{ position: "absolute", left: 96, right: 96, top: 138, textAlign: "center" }}>
      <Reveal text={text} frame={t} start={-14} stagger={2} size={size} accent={["·"]} />
      <div style={{ marginTop: 26, fontFamily: font.sans, fontSize: 34, fontWeight: 550, color: color.text2, opacity: tween(t, 6, 18), transform: `translateY(${(1 - tween(t, 6, 24)) * 16}px)` }}>{note}</div>
    </div>
  );
}

/** Centred on a point. */
function At({ x, y, children, style }: { x: number; y: number; children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ position: "absolute", left: x, top: y, width: 0, height: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ flexShrink: 0, ...style }}>{children}</div>
    </div>
  );
}

const caption: CSSProperties = { fontFamily: font.sans, fontSize: 34, fontWeight: 700, color: color.text, whiteSpace: "nowrap", textAlign: "center" };

/* 1 · Local · WSL · Remote */

const HOSTS: readonly { x: number; icon: IconName; name: string; detail: string; hit: number }[] = [
  { x: 420, icon: "vm", name: "Local", detail: "your machine", hit: 8 },
  { x: 960, icon: "terminal", name: "WSL", detail: "Remote - WSL", hit: 24 },
  { x: 1500, icon: "server-environment", name: "Remote", detail: "SSH · Dev Container", hit: 40 },
];

export function Hosts({ t }: { t: number }) {
  const y = 650;
  const head = lerp(0, 1940, tween(t, -6, 62, 0, 1, ease.soft));
  return (
    <>
      <Thread d={`M -20 ${y} L ${Math.max(1, head)} ${y}`} progress={0.999} width={5} head={head < 1920} />
      {HOSTS.map((h) => {
        const lit = springAt(t, h.hit, "pop");
        return (
          <div key={h.name}>
            <At x={h.x} y={y} style={{ width: 230, height: 230, borderRadius: 230, background: color.bg, boxShadow: `0 0 0 ${2 + lit * 2}px ${lit > 0.05 ? color.accent : color.lineStrong}, 0 0 ${lit * 80}px rgba(217,119,87,0.45)`, display: "flex", alignItems: "center", justifyContent: "center", transform: `scale(${0.9 + lit * 0.1})` }}>
              <Icon name={h.icon} size={92} style={{ color: lit > 0.3 ? color.accentText : color.text3 }} />
            </At>
            <At x={h.x} y={y + 190} style={{ ...caption, opacity: 0.35 + Math.min(1, lit) * 0.65 }}>
              {h.name}
              <div style={{ fontFamily: font.mono, fontSize: 26, fontWeight: 500, color: color.text2, marginTop: 10 }}>{h.detail}</div>
            </At>
          </div>
        );
      })}
    </>
  );
}

/* 2 · OpenAI Tunnel · Cloudflare · OAuth */

const RINGS = 11;

function Endpoint({ x, y, icon, label }: { x: number; y: number; icon: IconName; label: string }) {
  return (
    <At x={x} y={y} style={{ width: 300, height: 130, borderRadius: 24, background: color.surface2, boxShadow: shadow.float, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12 }}>
      <Icon name={icon} size={38} style={{ color: color.accentText }} />
      <span style={{ ...caption, fontSize: 28 }}>{label}</span>
    </At>
  );
}

export function Tunnels({ t }: { t: number }) {
  const y = 660;
  const flow = ((t + 20) * 2.4) % 84;
  const pulse = tween(t, 4, 50, 0, 1, ease.soft);
  const consent = springAt(t, 34, "pop");
  const ring = (i: number, half: "back" | "front") => {
    const x = 520 + i * 84 + flow;
    const fade = Math.min(1, (x - 500) / 90, (1440 - x) / 90);
    if (fade <= 0) return null;
    return <path key={i} d={`M ${x} ${y - 140} A 42 140 0 0 ${half === "back" ? 0 : 1} ${x} ${y + 140}`} fill="none" stroke={half === "back" ? color.textDim : color.text2} strokeWidth={half === "back" ? 2 : 3} opacity={fade} />;
  };
  const tube = (half: "back" | "front") => (
    <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
      {Array.from({ length: RINGS }, (_, i) => ring(i, half))}
      <path d={`M 540 ${y + (half === "back" ? -140 : 140)} L 1380 ${y + (half === "back" ? -140 : 140)}`} stroke={color.lineStrong} strokeWidth={2} />
    </svg>
  );
  return (
    <>
      {tube("back")}
      <Thread d={`M 450 ${y} L 1470 ${y}`} progress={1} width={5} head={false} />
      <Thread d={`M 450 ${y} L 1470 ${y}`} progress={pulse} tail={0.12} width={10} />
      {tube("front")}
      <Endpoint x={280} y={y} icon="comment-discussion" label="Hosted client" />
      <Endpoint x={1640} y={y} icon="code" label="Your editor" />
      <At x={960} y={y + 215} style={{ ...caption, fontFamily: font.mono, fontSize: 28, fontWeight: 500, color: color.text2, opacity: tween(t, 10, 18) }}>
        OpenAI Secure MCP Tunnel · Cloudflare Named / Quick
      </At>
      <At x={1640} y={y + 170} style={{ display: "flex", alignItems: "center", gap: 14, padding: "18px 26px", borderRadius: 16, background: color.surface1, boxShadow: `0 0 0 2px ${color.accent}, ${shadow.float}`, ...caption, fontSize: 24, opacity: Math.min(1, consent * 2), transform: `translateY(${(1 - consent) * 30}px)` }}>
        <Icon name="key" size={28} style={{ color: color.accent }} />
        OAuth 2.1 consent
      </At>
    </>
  );
}

/* 3 · Browser · Memory · Skills */

const MEMORY_ROWS = ["charge() retries on timeout", "tests live in test/", "use pnpm, not npm"] as const;
const SKILL_LINES = [0.82, 0.64, 0.9, 0.5, 0.74] as const;

export function Context({ t }: { t: number }) {
  const y = 650;
  const head = lerp(0, 1940, tween(t, -4, 60, 0, 1, ease.soft));
  const enter = (at: number, tilt: number): CSSProperties => {
    const s = springAt(t, at, "snappy");
    return { opacity: Math.min(1, s * 2), transform: `perspective(1400px) translateY(${(1 - s) * 120}px) rotateY(${tilt}deg)` };
  };
  const labels: readonly (readonly [number, string])[] = [[400, "Camoufox browser"], [960, "Project memory"], [1520, "Read-only skills"]];
  return (
    <>
      <Thread d={`M -20 ${y} L ${Math.max(1, head)} ${y}`} progress={0.999} width={5} head={head < 1920} />
      <div style={{ position: "absolute", left: 160, top: 470, width: 480, height: 340, ...enter(2, 16) }}>
        <Window x={0} y={0} w={480} h={340} title="localhost:3000/checkout" icon="globe">
          <div style={{ position: "absolute", left: 36, top: 30, width: 240, height: 22, borderRadius: 8, background: color.text3 }} />
          <div style={{ position: "absolute", left: 36, top: 76, width: 408, height: 64, borderRadius: 12, background: color.surface2 }} />
          <div style={{ position: "absolute", left: 36, top: 156, width: 408, height: 40, borderRadius: 12, background: color.surface2 }} />
          <div style={{ position: "absolute", left: 36, top: 216, width: 408, height: 52, borderRadius: 12, background: color.accentFill, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, fontWeight: 700, transform: `scale(${1 - 0.06 * (tween(t, 30, 5) - tween(t, 36, 8))})` }}>Pay now</div>
        </Window>
      </div>
      <div style={{ position: "absolute", left: 720, top: 470, width: 480, height: 340, ...enter(12, 0) }}>
        {MEMORY_ROWS.map((row, i) => {
          const s = springAt(t, 16 + i * 8, "pop");
          return (
            <div key={row} style={{ position: "absolute", left: 0, right: 0, top: 24 + i * 108, height: 92, borderRadius: "50% / 20px", background: color.surface2, boxShadow: `0 12px 0 ${color.bg}, 0 13px 0 1px ${color.lineStrong}, 0 0 0 1px ${color.lineStrong}`, display: "flex", alignItems: "center", justifyContent: "center", gap: 14, fontFamily: font.mono, fontSize: 21, color: color.text, transform: `translateY(${(1 - s) * -40}px)`, opacity: Math.min(1, s * 2) }}>
              <Icon name="database" size={24} style={{ color: color.accentText }} />
              {row}
            </div>
          );
        })}
      </div>
      <div style={{ position: "absolute", left: 1310, top: 455, width: 420, height: 370, ...enter(22, -16) }}>
        <div style={{ position: "absolute", left: 0, top: 0, width: 420, height: 370, borderRadius: 18, background: color.cream1, boxShadow: shadow.window, padding: "34px 40px", boxSizing: "border-box", color: color.creamText }}>
          <div style={{ display: "flex", alignItems: "center", gap: 14, fontFamily: font.mono, fontWeight: 700, fontSize: 30 }}>
            <Icon name="library" size={32} style={{ color: color.accentFill }} />
            SKILL.md
          </div>
          {SKILL_LINES.map((w, i) => (
            <div key={i} style={{ marginTop: i === 0 ? 40 : 26, height: 16, borderRadius: 8, width: `${w * 100 * tween(t, 28 + i * 4, 18)}%`, background: "rgba(61,57,41,0.18)" }} />
          ))}
        </div>
      </div>
      {labels.map(([x, label], i) => (
        <At key={label} x={x} y={890} style={{ ...caption, opacity: tween(t, 8 + i * 10, 16) }}>{label}</At>
      ))}
    </>
  );
}

/* 4 · One workspace at a time. */

function Editor({ x, y, w, h, name, active, style }: { x: number; y: number; w: number; h: number; name: string; active: number; style?: CSSProperties }) {
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, height: h, ...style }}>
      <Window x={0} y={0} w={w} h={h} title={`${name} — Visual Studio Code`} style={active > 0 ? { boxShadow: `0 0 0 ${3 * active}px ${color.accent}, 0 0 ${90 * active}px rgba(217,119,87,0.35), ${shadow.window}` } : undefined}>
        {[0.55, 0.78, 0.42, 0.66, 0.5].map((l, i) => (
          <div key={i} style={{ position: "absolute", left: 40 + (i % 3 === 0 ? 0 : 30), top: 30 + i * 34, width: l * (w - 140), height: 12, borderRadius: 6, background: "rgba(236,234,225,0.14)" }} />
        ))}
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 26, display: "flex", justifyContent: "center" }}>
          <span style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 24px", borderRadius: 40, background: active > 0.5 ? color.accentSoft : color.surface2, fontFamily: font.sans, fontSize: 26, fontWeight: 700, color: active > 0.5 ? color.accentText : color.text3 }}>
            <Icon name={active > 0.5 ? "circle-filled" : "circle-slash"} size={20} />
            {active > 0.5 ? "Active" : "Not active"}
          </span>
        </div>
      </Window>
    </div>
  );
}

export function OneWorkspace({ t }: { t: number }) {
  const active = springAt(t, 22, "snappy");
  const spread = springAt(t, -4, "snappy");
  return (
    <>
      <Editor x={lerp(660, 92, spread)} y={500} w={600} h={340} name="api" active={0} style={{ opacity: 0.55, transform: "scale(0.86)" }} />
      <Editor x={lerp(660, 1228, spread)} y={500} w={600} h={340} name="docs" active={0} style={{ opacity: 0.55, transform: "scale(0.86)" }} />
      <Thread d="M -20 990 C 420 990 620 990 960 872" progress={tween(t, -2, 26, 0, 1, ease.soft)} width={5} />
      <Editor x={610} y={456} w={700} h={416} name={PROJECT} active={active} />
    </>
  );
}

