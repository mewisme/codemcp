import { createContext, useContext, type CSSProperties, type ReactNode } from "react";
import { color, font, PACE, ramp } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";

/** The looks of the redrawn clients and consoles. Each is calm and its own; none copies a brand. */
export interface Skin {
  bg: string; side: string; raised: string; text: string; soft: string; faint: string; line: string; strong: string;
  main: string; onMain: string; bubble: string; tint: string; focus: string; ok: string; wait: string; no: string; radius: number; pill: number;
}
const paper = { text: color.ink, soft: color.soft, faint: "#8A8177", line: "#E8E2D7", strong: "#CFC6B8", main: "#2B2622", onMain: "#FFFFFF", focus: color.clay, ok: color.green, wait: color.clayFill, no: color.red };
export const skins = {
  claude: { ...paper, bg: "#FCFAF5", side: "#F4F0E6", raised: "#FFFFFF", bubble: "#EEE8DB", tint: "#F1ECE1", radius: 12, pill: 10 },
  chatgpt: { ...paper, bg: "#FFFFFF", side: "#F6F6F5", raised: "#FFFFFF", line: "#E9E9E7", strong: "#D2D2CF", soft: "#5F5F5C", faint: "#8B8B87", bubble: "#F0F0EE", tint: "#F3F3F1", radius: 18, pill: 40 },
  practice: { ...paper, bg: "#FBFCFB", side: "#EFF2EF", raised: "#FFFFFF", line: "#DFE5E0", strong: "#C3CCC5", soft: "#58625B", faint: "#818B84", bubble: "#E6ECE7", tint: "#EEF2EF", radius: 8, pill: 8 },
  neutral: { ...paper, bg: "#FAF9F9", side: "#F0EEEF", raised: "#FFFFFF", line: "#E5E1E3", strong: "#CBC5C9", soft: "#625B60", faint: "#8C858A", main: "#4A4250", bubble: "#E9E5E8", tint: "#F1EEF0", radius: 8, pill: 8 },
  openai: { ...paper, bg: "#FFFFFF", side: "#FAFAF9", raised: "#FFFFFF", line: "#EBEBE9", strong: "#D5D5D2", soft: "#62625F", faint: "#8E8E8A", bubble: "#F3F3F1", tint: "#F4F4F2", radius: 10, pill: 8 },
  cloudflare: { ...paper, bg: "#FFFFFF", side: "#F5F6F8", raised: "#FFFFFF", line: "#E3E6EB", strong: "#C6CCD5", soft: "#586070", faint: "#858D9B", main: "#2F5FA8", bubble: "#EEF1F6", tint: "#EDF1F8", radius: 6, pill: 6 },
  dark: { bg: "#1D1D1B", side: "#171715", raised: "#262624", text: "#ECEBE6", soft: "#BBB8AE", faint: "#8D8A80", line: "rgb(236 234 225 / 0.11)", strong: "rgb(236 234 225 / 0.22)", main: "#ECEBE6", onMain: "#1D1D1B", focus: "#D97757", bubble: "#31302D", tint: "#292926", ok: "#7BC08F", wait: "#E2997C", no: "#F08579", radius: 12, pill: 10 },
} satisfies Record<string, Skin>;

const SkinContext = createContext<Skin>(skins.claude);
export const useSkin = (): Skin => useContext(SkinContext);

/** Sizes used inside these windows, in their own pixels: 24 page title, 18 heading, 16 text, 14 small. */
export const face = (size: number, weight: number, tone: string, mono?: boolean): CSSProperties =>
  ({ font: `${weight} ${size}px/${Math.round(size * 1.42)}px ${mono ? font.mono : font.ui}`, color: tone, letterSpacing: mono ? "-0.02em" : "-0.006em" });

export const Surface = ({ skin, children }: { skin: Skin; children: ReactNode }) => (
  <SkinContext.Provider value={skin}><div style={{ position: "absolute", inset: 0, overflow: "hidden", background: skin.bg, ...face(16, 450, skin.text) }}>{children}</div></SkinContext.Provider>
);

export const box = (x: number, y: number, w: number, h: number): CSSProperties => ({ position: "absolute", left: x, top: y, width: w, height: h, boxSizing: "border-box" });

export const Btn = ({ a, label, icon, look = "main", style }: { a: string; label?: string; icon?: string; look?: "main" | "quiet" | "off"; style?: CSSProperties }) => {
  const s = useSkin(), { hover, down } = useTouch(a), main = look === "main";
  return (
    <div data-a={a} style={{ height: 40, boxSizing: "border-box", padding: label ? "0 18px" : 0, minWidth: 40, borderRadius: s.pill, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 7, whiteSpace: "nowrap", transform: down ? "scale(0.965)" : undefined,
      background: main ? s.main : look === "off" ? s.tint : hover ? s.tint : s.raised, filter: main && hover ? "brightness(1.22)" : undefined, boxShadow: look === "quiet" ? `inset 0 0 0 1.5px ${s.strong}` : undefined, ...face(16, 600, main ? s.onMain : look === "off" ? s.faint : s.text), ...style }}>
      {icon && <Icon name={icon} size={17} />}{label}
    </div>
  );
};

/** A text field. `on` is its focus, `hint` shows while there is no value. */
export const Input = ({ a, value, hint, on, mono, end, style }: { a: string; value?: ReactNode; hint?: string; on?: boolean; mono?: boolean; end?: ReactNode; style?: CSSProperties }) => {
  const s = useSkin(), { hover } = useTouch(a);
  return (
    <div data-a={a} style={{ height: 44, boxSizing: "border-box", borderRadius: Math.min(s.radius, 10), background: s.raised, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 14px", whiteSpace: "nowrap", boxShadow: on ? `inset 0 0 0 2px ${s.focus}` : `inset 0 0 0 1.5px ${hover ? s.faint : s.strong}`, ...face(mono && value ? 15 : 16, 480, value ? s.text : s.faint, Boolean(mono && value)), ...style }}>
      <span>{value ?? hint}</span>{end}
    </div>
  );
};

export const Label = ({ children }: { children: ReactNode }) => <div style={{ ...face(15, 600, useSkin().soft), marginBottom: 7 }}>{children}</div>;

export const Radio = ({ on }: { on: boolean }) => {
  const s = useSkin();
  return <span style={{ width: 18, height: 18, borderRadius: 9, flex: "none", boxSizing: "border-box", border: on ? `5.5px solid ${s.main}` : `1.5px solid ${s.strong}`, background: s.raised }} />;
};

export const Check = ({ on }: { on: boolean }) => {
  const s = useSkin();
  return <span style={{ width: 20, height: 20, borderRadius: 5, flex: "none", display: "grid", placeItems: "center", background: on ? s.main : s.raised, boxShadow: on ? undefined : `inset 0 0 0 1.5px ${s.strong}` }}>{on && <Icon name="check" size={16} color={s.onMain} />}</span>;
};

/** An on/off switch; `at` is the film frame it turns on. */
export const Toggle = ({ at }: { at: number | undefined }) => {
  const s = useSkin(), t = useT(), p = at === undefined ? 0 : ramp(t, at, at + PACE.feedback + 3);
  return (
    <span style={{ width: 40, height: 23, borderRadius: 12, flex: "none", position: "relative", background: p > 0.5 ? s.ok : s.strong }}>
      <span style={{ position: "absolute", top: 3, left: 3 + 17 * p, width: 17, height: 17, borderRadius: 9, background: "#fff" }} />
    </span>
  );
};

/** Has this moment come? Without a moment it never does. */
export const since = (t: number, at: number | undefined): boolean => at !== undefined && t >= at;
/** Dialogs open and close evenly, without a flash. */
const CLOSE = 14;
const even = (x: number): number => x * x * (3 - 2 * x);
const shown = (t: number, from: number | undefined, to: number | undefined, dur: number): number =>
  from === undefined ? 0 : Math.min(ramp(t, from, from + dur, 0, 1, even), to === undefined ? 1 : 1 - ramp(t, to, to + CLOSE, 0, 1, even));

/** A menu or dialog that opens at `from` and is gone after `to`. */
export const Pop = ({ from, to, origin = "50% 30%", style, children }: { from: number | undefined; to?: number; origin?: string; style: CSSProperties; children: ReactNode }) => {
  const s = useSkin(), p = shown(useT(), from, to, PACE.dialog);
  if (p <= 0) return null;
  return <div style={{ position: "absolute", boxSizing: "border-box", borderRadius: s.radius + 2, background: s.raised, boxShadow: "0 0 0 1px rgb(36 31 27 / 0.13), 0 24px 54px -18px rgb(36 31 27 / 0.42)", opacity: p, transform: `scale(${0.965 + 0.035 * p})`, transformOrigin: origin, ...style }}>{children}</div>;
};

/** The veil behind a dialog. */
export const Veil = ({ from, to }: { from: number | undefined; to?: number }) => <div style={{ position: "absolute", inset: 0, background: "rgb(36 31 27 / 0.26)", opacity: shown(useT(), from, to, PACE.dialog) }} />;

/** A row that a menu offers. */
export const Item = ({ a, icon, label, end }: { a: string; icon: string; label: string; end?: ReactNode }) => {
  const s = useSkin(), { hover } = useTouch(a);
  return <div data-a={a} style={{ height: 42, borderRadius: Math.max(6, s.radius - 4), display: "flex", alignItems: "center", gap: 10, padding: "0 12px", whiteSpace: "nowrap", background: hover ? s.tint : undefined, ...face(16, 530, s.text) }}><Icon name={icon} size={18} color={s.soft} />{label}<span style={{ marginLeft: "auto", display: "grid" }}>{end}</span></div>;
};

/** Quiet lines where a real page has entries that do not matter here. */
export const Bars = ({ widths, gap = 22 }: { widths: number[]; gap?: number }) => {
  const s = useSkin();
  return <div style={{ display: "grid", gap }}>{widths.map((w, i) => <span key={i} style={{ width: w, height: 9, borderRadius: 5, background: s.line }} />)}</div>;
};

/** Left navigation of a page: its name, the open entry and quiet neighbours. */
export const Side = ({ name, icon, here, above = [96, 74], below = [88, 112, 70, 98], first }: { name: string; icon: string; here: string; above?: number[]; below?: number[]; first?: ReactNode }) => {
  const s = useSkin();
  return (
    <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 220, boxSizing: "border-box", padding: "20px 14px", background: s.side, borderRight: `1px solid ${s.line}` }}>
      <div style={{ padding: "0 10px 20px", ...face(18, 650, s.text) }}>{name}</div>
      {first}
      <div style={{ padding: "8px 12px 20px" }}><Bars widths={above} /></div>
      <div style={{ height: 40, borderRadius: Math.min(s.radius, 10), display: "flex", alignItems: "center", gap: 10, padding: "0 12px", background: s.bubble, ...face(16, 600, s.text) }}><Icon name={icon} size={18} color={s.text} />{here}</div>
      <div style={{ padding: "22px 12px" }}><Bars widths={below} /></div>
    </div>
  );
};
