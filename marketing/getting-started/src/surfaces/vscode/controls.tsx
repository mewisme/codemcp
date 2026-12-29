import type { CSSProperties, ReactNode } from "react";
import { font, themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";

/** The controls of the CodeMCP pages and dialogs. `a` is the anchor for camera and cursor; hover and press come from the cursor. */

const ring = (theme: ThemeName) => `0 0 0 2px ${themes[theme].bg}, 0 0 0 4px ${themes[theme].accent}`;
const mix = (color: string, amount: number, base = "transparent") => `color-mix(in srgb, ${color} ${amount}%, ${base})`;

export type Look = "primary" | "plain" | "danger" | "quiet" | "link";

/** `focus` draws the keyboard focus ring; `trail` is an icon after the label. */
export const Button = ({ a, label, icon, trail, look = "plain", disabled, focus, small, theme }: {
  a?: string; label: string; icon?: string; trail?: string; look?: Look; disabled?: boolean; focus?: boolean; small?: boolean; theme: ThemeName;
}) => {
  const c = themes[theme];
  const touch = useTouch(disabled ? undefined : a);
  const skin: Record<Look, CSSProperties> = {
    primary: { background: touch.hover ? mix(c.fill, 88, theme === "light" ? "#000" : "#fff") : c.fill, color: c.onFill },
    plain: { background: touch.hover ? c.raised : c.elevated, color: c.text, boxShadow: `inset 0 0 0 1px ${c.lineStrong}` },
    danger: { background: mix(c.danger, touch.hover ? 20 : 11), color: c.danger, boxShadow: `inset 0 0 0 1px ${mix(c.danger, 28)}` },
    quiet: { background: touch.hover ? c.raised : "transparent", color: c.text },
    link: { background: "transparent", color: c.link, textDecoration: touch.hover ? "underline" : "none", padding: 0 },
  };
  return (
    <span data-a={a} style={{
      display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, height: small ? 24 : 30, padding: small ? "0 10px" : "0 13px", borderRadius: 6, flex: "none",
      font: `600 13px/1 ${font.ui}`, whiteSpace: "nowrap", opacity: disabled ? 0.45 : 1, transform: touch.down ? "scale(0.965)" : undefined, ...skin[look],
      ...(focus ? { boxShadow: ring(theme) } : {}),
    }}>
      {icon && <Icon name={icon} size={15} />}{label}{trail && <Icon name={trail} size={15} />}
    </span>
  );
};

/** `p` moves the knob between off (0) and on (1) when the change itself is on screen. */
export const Switch = ({ a, on, p = on ? 1 : 0, disabled, theme }: { a?: string; on: boolean; p?: number; disabled?: boolean; theme: ThemeName }) => {
  const c = themes[theme];
  const touch = useTouch(disabled ? undefined : a);
  return (
    <span data-a={a} style={{
      position: "relative", display: "inline-block", width: 36, height: 20, borderRadius: 10, flex: "none", opacity: disabled ? 0.55 : 1,
      background: mix(c.fill, p * 100, c.raised), boxShadow: `inset 0 0 0 1px ${mix("transparent", p * 100, c.text3)}${touch.hover ? `, 0 0 0 4px ${mix(c.accent, 22)}` : ""}`,
    }}>
      <span style={{ position: "absolute", top: 3, left: 3 + 16 * p, width: 14, height: 14, borderRadius: 7, background: mix(c.onFill, p * 100, c.text3), transform: touch.down ? "scaleX(1.18)" : undefined }} />
    </span>
  );
};

export const Checkbox = ({ a, on, label, disabled, focus, theme }: { a?: string; on: boolean; label?: ReactNode; disabled?: boolean; focus?: boolean; theme: ThemeName }) => {
  const c = themes[theme];
  const touch = useTouch(disabled ? undefined : a);
  return (
    <span data-a={a} style={{ display: "inline-flex", alignItems: "center", gap: 9, font: `450 13px/18px ${font.ui}`, color: c.text, opacity: disabled ? 0.55 : 1 }}>
      <span style={{
        display: "grid", placeItems: "center", width: 16, height: 16, borderRadius: 4, flex: "none", color: c.onFill, background: on ? c.fill : c.elevated,
        boxShadow: focus ? ring(theme) : `inset 0 0 0 ${on ? 0 : 1.25}px ${c.text3}${touch.hover ? `, 0 0 0 4px ${mix(c.accent, 22)}` : ""}`, transform: touch.down ? "scale(0.88)" : undefined,
      }}>{on && <Icon name="check" size={13} />}</span>
      {label}
    </span>
  );
};

/** One line of text. `masked` shows dots, `focus` the ring and a caret after the text. */
export const Field = ({ a, value, placeholder, focus, masked, w, trail, theme }: {
  a?: string; value: string; placeholder?: string; focus?: boolean; masked?: boolean; w?: number | string; trail?: ReactNode; theme: ThemeName;
}) => {
  const c = themes[theme];
  const touch = useTouch(a);
  return (
    <span data-a={a} style={{
      display: "flex", alignItems: "center", boxSizing: "border-box", width: w ?? "100%", height: 32, padding: "0 10px", borderRadius: 6, background: c.elevated, overflow: "hidden",
      boxShadow: `inset 0 0 0 ${focus ? 2 : 1}px ${focus ? c.accent : touch.hover ? c.text3 : c.lineStrong}`, font: `450 13px/18px ${font.ui}`, color: value ? c.text : c.text3, whiteSpace: "pre",
    }}>
      {value ? (masked ? <span style={{ letterSpacing: "0.12em" }}>{"•".repeat(value.length)}</span> : value) : !focus && placeholder}
      {focus && <span style={{ width: 1.5, height: 17, marginLeft: 1, background: c.text, flex: "none" }} />}
      {focus && !value && placeholder && <span style={{ marginLeft: 2 }}>{placeholder}</span>}
      {trail && <span style={{ marginLeft: "auto", color: c.text3, display: "flex" }}>{trail}</span>}
    </span>
  );
};

/** A closed select; draw its open list with `Menu`. */
export const Select = ({ a, value, w, focus, theme }: { a?: string; value: string; w?: number | string; focus?: boolean; theme: ThemeName }) => {
  const c = themes[theme];
  const touch = useTouch(a);
  return (
    <span data-a={a} style={{
      display: "inline-flex", alignItems: "center", justifyContent: "space-between", gap: 10, boxSizing: "border-box", width: w, height: 32, padding: "0 9px 0 11px", borderRadius: 6, background: touch.hover ? c.raised : c.elevated,
      boxShadow: focus ? ring(theme) : `inset 0 0 0 1px ${c.lineStrong}`, font: `450 13px/18px ${font.ui}`, color: c.text, whiteSpace: "nowrap",
    }}>{value}<Icon name="chevron-down" size={14} color={c.text3} /></span>
  );
};

export interface MenuItem { a?: string; label: string; icon?: string; checked?: boolean; danger?: boolean }
const Item = ({ item, theme }: { item: MenuItem; theme: ThemeName }) => {
  const c = themes[theme];
  const { hover } = useTouch(item.a);
  return (
    <span data-a={item.a} style={{ display: "flex", alignItems: "center", gap: 9, height: 28, padding: "0 10px", borderRadius: 5, background: hover ? c.raised : "transparent", color: item.danger ? c.danger : c.text, font: `450 13px/18px ${font.ui}`, whiteSpace: "nowrap" }}>
      {item.icon && <Icon name={item.icon} size={15} color={item.danger ? c.danger : c.text2} />}{item.label}{item.checked && <span style={{ marginLeft: "auto", paddingLeft: 14, display: "flex" }}><Icon name="check" size={14} /></span>}
    </span>
  );
};
/** An open menu or select list. Place it with `style`. */
export const Menu = ({ a, items, theme, style }: { a?: string; items: MenuItem[]; theme: ThemeName; style?: CSSProperties }) => {
  const c = themes[theme];
  return (
    <div data-a={a} style={{ display: "flex", flexDirection: "column", gap: 1, padding: 5, borderRadius: 8, background: c.elevated, boxShadow: `0 0 0 1px ${c.lineStrong}, 0 12px 30px -8px rgb(0 0 0 / ${theme === "dark" ? 0.6 : 0.28})`, ...style }}>
      {items.map((item) => <Item key={item.label} item={item} theme={theme} />)}
    </div>
  );
};

export type State = "ok" | "warn" | "error" | "neutral" | "info";
export const stateColor = (tone: State, theme: ThemeName): string => {
  const c = themes[theme];
  return { ok: c.success, warn: c.warning, error: c.danger, neutral: c.text2, info: c.info }[tone];
};

/** A state in words, with its icon. */
export const Badge = ({ a, tone, icon, label, theme }: { a?: string; tone: State; icon?: string; label: string; theme: ThemeName }) => (
  <span data-a={a} style={{ display: "inline-flex", alignItems: "center", gap: 5, font: `500 13px/18px ${font.ui}`, color: stateColor(tone, theme), whiteSpace: "nowrap" }}>
    {icon && <Icon name={icon} size={15} />}{label}
  </span>
);
