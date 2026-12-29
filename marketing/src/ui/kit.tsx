/** Shared, deterministic interface pieces. All animation state comes in as props. */
import type { CSSProperties, ReactNode } from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { color, font, shadow } from "../design/tokens.ts";
import { rand } from "../design/motion.ts";
import { CODICONS, type IconName } from "./icons.gen.ts";

export function Icon({ name, size = 18, style }: { name: IconName; size?: number; style?: CSSProperties }) {
  return <span style={{ fontFamily: font.icons, fontSize: size, lineHeight: 1, display: "inline-block", width: size, height: size, ...style }}>{String.fromCodePoint(CODICONS[name])}</span>;
}

/**
 * Static noise of 0–3 levels added over the whole picture. The faint glows span only a few 8-bit
 * steps, which show as rings (banding) without it. Goes on top of everything else.
 */
export function Dither() {
  return <Img src={staticFile("dither.png")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", mixBlendMode: "plus-lighter", pointerEvents: "none" }} />;
}

/** The film's ground: warm darkness with two slow lights and faint parallax dust. */
export function Backdrop({ frame, theme = "dark", glow = 1 }: { frame: number; theme?: "dark" | "light"; glow?: number }) {
  const dark = theme === "dark";
  const x = 50 + Math.sin(frame / 260) * 12;
  const y = 30 + Math.cos(frame / 310) * 8;
  return (
    <AbsoluteFill style={{ background: dark ? color.ink : color.cream, overflow: "hidden" }}>
      <AbsoluteFill style={{ opacity: glow, background: `radial-gradient(1200px 800px at ${x}% ${y}%, ${dark ? "rgba(217,119,87,0.11)" : "rgba(217,119,87,0.13)"}, transparent 70%), radial-gradient(1400px 900px at ${100 - x}% 110%, ${dark ? "rgba(236,234,225,0.055)" : "rgba(61,57,41,0.06)"}, transparent 70%)` }} />
      {Array.from({ length: 46 }, (_, i) => {
        const depth = 0.3 + rand(i) * 0.7;
        const px = (rand(i + 1) * 2040 - 60 + frame * 0.12 * depth) % 1980;
        const py = (rand(i + 2) * 1140 - frame * 0.09 * depth + 6000) % 1140;
        return <span key={i} style={{ position: "absolute", left: px - 30, top: py - 30, width: 2 + depth * 2, height: 2 + depth * 2, borderRadius: 9, background: dark ? color.text : color.creamText, opacity: 0.05 + depth * 0.09 }} />;
      })}
      <AbsoluteFill style={{ background: `radial-gradient(1500px 950px at 50% 50%, transparent 55%, ${dark ? "rgba(0,0,0,0.5)" : "rgba(61,57,41,0.10)"} 100%)` }} />
    </AbsoluteFill>
  );
}

/** A neutral desktop window. Position and size are in stage pixels. */
export function Window({ x, y, w, h, title, children, theme = "dark", style, icon }: {
  x: number; y: number; w: number; h: number; title?: ReactNode; children?: ReactNode; theme?: "dark" | "light"; style?: CSSProperties; icon?: IconName;
}) {
  const dark = theme === "dark";
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, height: h, borderRadius: 16, background: dark ? color.bg : "#ffffff", boxShadow: dark ? shadow.window : shadow.lift, display: "flex", flexDirection: "column", overflow: "hidden", color: dark ? color.text : color.creamText, fontFamily: font.sans, ...style }}>
      <div style={{ height: 48, flexShrink: 0, display: "flex", alignItems: "center", gap: 10, padding: "0 18px", background: dark ? color.surface1 : color.cream1, borderBottom: `1px solid ${dark ? color.line : color.creamLine}` }}>
        {[0, 1, 2].map((i) => <span key={i} style={{ width: 12, height: 12, borderRadius: 6, background: dark ? "rgba(236,234,225,0.16)" : "rgba(61,57,41,0.16)" }} />)}
        <div style={{ flex: 1, display: "flex", justifyContent: "center", alignItems: "center", gap: 8, fontSize: 15, fontWeight: 600, color: dark ? color.text3 : color.creamText3, marginRight: 56 }}>
          {icon && <Icon name={icon} size={16} />}
          {title}
        </div>
      </div>
      <div style={{ flex: 1, position: "relative", minHeight: 0 }}>{children}</div>
    </div>
  );
}

const KEYWORDS = new Set("import export from async function for let const return try catch if throw new await type interface test assert".split(" "));

function highlight(line: string, dark: boolean): ReactNode[] {
  const palette = dark
    ? { kw: "#e2997c", str: "#a9c08a", num: "#d8b46c", fn: "#85b3e8", com: "#6e6c65", punct: "#99968c", id: "#ecebe6" }
    : { kw: "#a94626", str: "#4d6b2f", num: "#855800", fn: "#2f66a8", com: "#9b988e", punct: "#6b685f", id: "#1f1e1b" };
  const parts = line.match(/\/\/.*|`[^`]*`?|"[^"]*"?|\d+|[A-Za-z_$][\w$]*|\s+|./g) ?? [];
  return parts.map((p, i) => {
    let c = palette.id;
    if (p.startsWith("//")) c = palette.com;
    else if (p[0] === '"' || p[0] === "`") c = palette.str;
    else if (/^\d/.test(p)) c = palette.num;
    else if (KEYWORDS.has(p)) c = palette.kw;
    else if (/^[A-Za-z_$]/.test(p) && parts[i + 1] === "(") c = palette.fn;
    else if (!/^[\w$\s]/.test(p)) c = palette.punct;
    return <span key={i} style={{ color: c }}>{p}</span>;
  });
}

export interface CodeLine {
  text: string;
  /** Line number shown in the gutter; omit for none. */
  n?: number;
  mark?: "add" | "del" | "hit";
  /** 0..1 opacity of the mark and line. */
  strength?: number;
  opacity?: number;
  /** Height factor 0..1, to open or close diff lines. */
  grow?: number;
}

/** Monospace source with a gutter and optional diff marks. */
export function Code({ lines, size = 22, theme = "dark", style }: { lines: readonly CodeLine[]; size?: number; theme?: "dark" | "light"; style?: CSSProperties }) {
  const dark = theme === "dark";
  const row = Math.round(size * 1.75);
  return (
    <div style={{ fontFamily: font.mono, fontSize: size, lineHeight: `${row}px`, fontVariantLigatures: "none", ...style }}>
      {lines.map((l, i) => {
        const s = l.strength ?? 1;
        const bg = l.mark === "add" ? `rgba(123,192,143,${0.17 * s})` : l.mark === "del" ? `rgba(240,133,121,${0.17 * s})` : l.mark === "hit" ? `rgba(217,119,87,${0.22 * s})` : "transparent";
        const bar = l.mark === "add" ? color.success : l.mark === "del" ? color.danger : l.mark === "hit" ? color.accent : "transparent";
        return (
          <div key={i} style={{ display: "flex", height: row * (l.grow ?? 1), overflow: "hidden", background: bg, boxShadow: l.mark ? `inset 3px 0 0 ${bar}` : undefined, opacity: l.opacity ?? 1, whiteSpace: "pre" }}>
            <span style={{ width: size * 3, flexShrink: 0, textAlign: "right", paddingRight: size * 0.9, color: dark ? color.textDim : "#9b988e" }}>{l.n ?? ""}</span>
            <span style={{ width: size * 1.1, flexShrink: 0, color: bar }}>{l.mark === "add" ? "+" : l.mark === "del" ? "−" : " "}</span>
            <span>{highlight(l.text, dark)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Pointer. Coordinates are the tip. `press` 0..1 shrinks it and draws a ripple. */
export function Cursor({ x, y, press = 0, scale = 1 }: { x: number; y: number; press?: number; scale?: number }) {
  return (
    <div style={{ position: "absolute", left: x, top: y, pointerEvents: "none", zIndex: 50 }}>
      {press > 0 && press < 1 && <span style={{ position: "absolute", left: -30, top: -30, width: 60, height: 60, borderRadius: 40, border: `3px solid ${color.accent}`, transform: `scale(${0.3 + press * 1.3})`, opacity: 1 - press }} />}
      <svg width={34 * scale} height={34 * scale} viewBox="0 0 24 24" style={{ position: "absolute", left: -6, top: -3, transform: `scale(${1 - Math.sin(Math.PI * Math.min(1, press * 2)) * 0.18})`, filter: "drop-shadow(0 4px 8px rgba(0,0,0,0.45))" }}>
        <path d="M5 2.5 L5 19.5 L9.6 15.6 L12.4 21.8 L15.6 20.4 L12.8 14.4 L19 14 Z" fill="#fff" stroke="#141312" strokeWidth="1.4" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/** A large physical key. `press` 0..1 pushes it down. */
export function Keycap({ label, w = 180, h = 170, press = 0, theme = "dark", style }: { label: ReactNode; w?: number; h?: number; press?: number; theme?: "dark" | "light"; style?: CSSProperties }) {
  const dark = theme === "dark";
  const lift = 18 * (1 - press);
  return (
    <div style={{ width: w, height: h + 18, position: "relative", ...style }}>
      <div style={{ position: "absolute", left: 0, right: 0, top: 18, height: h, borderRadius: 30, background: dark ? "#0b0b0a" : "#cfccc2", boxShadow: "0 30px 50px rgba(0,0,0,0.4)" }} />
      <div style={{ position: "absolute", left: 0, right: 0, top: 18 - lift, height: h, borderRadius: 30, background: dark ? `linear-gradient(180deg, #3a3a36, #262624)` : `linear-gradient(180deg, #ffffff, #efede6)`, border: `1px solid ${dark ? "rgba(236,234,225,0.16)" : "rgba(61,57,41,0.14)"}`, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: font.sans, fontWeight: 700, fontSize: h * 0.34, color: dark ? color.text : color.creamText }}>
        {label}
      </div>
    </div>
  );
}

/** One CodeMCP tool call, as the film shows it travelling and resolving. */
export function ToolChip({ tool, detail, state = "done", style, size = 20 }: { tool: string; detail?: ReactNode; state?: "running" | "done" | "waiting" | "failed"; style?: CSSProperties; size?: number }) {
  const icon: IconName = state === "done" ? "check" : state === "failed" ? "close" : state === "waiting" ? "shield" : "loading";
  const tint = state === "done" ? color.success : state === "failed" ? color.danger : state === "waiting" ? color.warning : color.accent;
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: size * 0.6, padding: `${size * 0.55}px ${size * 0.85}px`, borderRadius: size * 0.6, background: color.surface1, boxShadow: `0 0 0 1px ${color.lineStrong}`, fontFamily: font.mono, fontSize: size, color: color.text, whiteSpace: "nowrap", ...style }}>
      <Icon name={icon} size={size} style={{ color: tint }} />
      <span style={{ fontWeight: 600 }}>{tool}</span>
      {detail !== undefined && <span style={{ color: color.text3 }}>{detail}</span>}
    </div>
  );
}
