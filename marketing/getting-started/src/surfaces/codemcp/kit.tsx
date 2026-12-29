import type { CSSProperties, ReactNode } from "react";
import { font, PACE, ramp, themes, travel, type ThemeName } from "../../lib/design";
import { useT } from "../../lib/clock";
import { useTouch } from "../../ui/pointer";
import { Icon } from "../../ui/Icon";
import { Button } from "../vscode/controls";

export type StatusTone = "ok" | "warn" | "error" | "neutral";

export const toneOf = (theme: ThemeName, tone: StatusTone): string => {
  const c = themes[theme];
  return tone === "ok" ? c.success : tone === "warn" ? c.warning : tone === "error" ? c.danger : c.text2;
};

export const text = {
  title: { font: `650 20px/26px ${font.ui}`, letterSpacing: "-0.012em" },
  heading: { font: `600 12.5px/18px ${font.ui}` },
  row: { font: `600 13.5px/19px ${font.ui}` },
  small: { font: `450 12.75px/18px ${font.ui}` },
} satisfies Record<string, CSSProperties>;

/** A word with an icon, the way every page states a status. `turning` keeps the icon going round. */
export const Status = ({ a, theme, tone, icon, label, turning }: { a?: string; theme: ThemeName; tone: StatusTone; icon: string; label: string; turning?: boolean }) => (
  <span data-a={a} style={{ display: "inline-flex", alignItems: "center", gap: 6, font: `550 13px/18px ${font.ui}`, color: toneOf(theme, tone), whiteSpace: "nowrap" }}>{turning ? <Turning icon={icon} size={15} /> : <Icon name={icon} size={15} />}{label}</span>
);
/** Something that is still being tried: one turn in 72 film frames. */
export const Turning = ({ icon, size }: { icon: string; size: number }) => <span style={{ display: "grid", width: size, height: size, transform: `rotate(${useT() * 5}deg)` }}><Icon name={icon} size={size} /></span>;

/** Addresses, tokens and file names, without the ligatures that pull `://` apart. */
export const mono: CSSProperties = { font: `500 13px/19px ${font.mono}`, fontVariantLigatures: "none" };

export const Head = ({ theme, title, aside }: { theme: ThemeName; title: string; aside?: ReactNode }) => (
  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 32, ...text.title, color: themes[theme].text }}>{title}{aside}</div>
);

/** The tabs of a page. Their anchors are `tab-` and the first word of the label. */
export const Tabs = ({ theme, items, current, count }: { theme: ThemeName; items: string[]; current: string; count?: { tab: string; n: number } }) => (
  <div style={{ display: "flex", gap: 22, marginTop: 10, borderBottom: `1px solid ${themes[theme].line}` }}>
    {items.map((label) => <Tab key={label} theme={theme} label={label} on={label === current} {...(count?.tab === label ? { n: count.n } : {})} />)}
  </div>
);
const Tab = ({ theme, label, on, n }: { theme: ThemeName; label: string; on: boolean; n?: number }) => {
  const c = themes[theme], a = `tab-${label.toLowerCase().replaceAll(" ", "-")}`;
  const { hover } = useTouch(a);
  return (
    <span data-a={a} style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 0 8px", marginBottom: -1, font: `${on ? 600 : 500} 13px/18px ${font.ui}`, color: on || hover ? c.text : c.text2, borderBottom: `2px solid ${on ? c.accent : "transparent"}`, whiteSpace: "nowrap" }}>
      {label}{n !== undefined && <span style={{ minWidth: 17, textAlign: "center", padding: "0 4px", borderRadius: 5, background: c.raised, font: `600 11.5px/17px ${font.ui}`, color: c.text2 }}>{n}</span>}
    </span>
  );
};

export const Heading = ({ theme, children, aside }: { theme: ThemeName; children: string; aside?: ReactNode }) => (
  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 20, marginBottom: 4, ...text.heading, color: themes[theme].text2 }}>{children}{aside}</div>
);

/** One line of a list: icon, name, explanation, and what stands at its right end. */
export const Row = ({ a, theme, icon, title, detail, first, children, tight }: { a?: string; theme: ThemeName; icon?: string; title: string; detail?: ReactNode; first?: boolean; tight?: boolean; children?: ReactNode }) => {
  const c = themes[theme];
  const { hover } = useTouch(a);
  return (
    <div data-a={a} style={{ display: "flex", alignItems: "center", gap: 14, padding: `${tight ? 7 : 9}px 10px`, borderTop: first ? undefined : `1px solid ${c.line}`, background: hover ? c.surface : undefined }}>
      {icon && <span style={{ width: 30, height: 30, flex: "none", borderRadius: 7, display: "grid", placeItems: "center", background: c.surface, boxShadow: `inset 0 0 0 1px ${c.line}` }}><Icon name={icon} size={16} color={c.text2} /></span>}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ ...text.row, color: c.text }}>{title}</div>
        {detail !== undefined && <div style={{ ...text.small, color: c.text3 }}>{detail}</div>}
      </div>
      {children}
    </div>
  );
};

/** Name and value pairs. `a` names the value. */
export const Facts = ({ theme, items }: { theme: ThemeName; items: { a?: string; k: string; v: ReactNode; mono?: boolean }[] }) => (
  <div style={{ display: "grid", gridTemplateColumns: "190px 1fr", rowGap: 7, padding: "8px 0" }}>
    {items.map((f) => (
      <div key={f.k} style={{ display: "contents", font: `450 13px/19px ${font.ui}` }}>
        <span style={{ color: themes[theme].text3 }}>{f.k}</span>
        <span style={{ color: themes[theme].text }}><span data-a={f.a} style={f.mono ? mono : undefined}>{f.v}</span></span>
      </div>
    ))}
  </div>
);

/** The state of one connection at the top of its page. */
export const StateCard = ({ a, theme, icon, title, detail, detailAnchor, tone, children }: { a?: string; theme: ThemeName; icon: string; title: string; detail?: string; detailAnchor?: string; tone: StatusTone; children?: ReactNode }) => {
  const c = themes[theme];
  return (
    <div data-a={a} style={{ display: "flex", alignItems: "center", gap: 14, marginTop: 14, padding: "12px 16px", borderRadius: 9, background: c.surface, boxShadow: `inset 0 0 0 1px ${c.line}` }}>
      <Icon name={icon} size={19} color={toneOf(theme, tone)} />
      <div style={{ flex: 1 }}>
        <div style={{ ...text.row, color: c.text }}>{title}</div>
        {detail !== undefined && <span data-a={detailAnchor} style={{ ...(detail.startsWith("http") ? mono : text.small), color: c.text2 }}>{detail}</span>}
      </div>
      {children}
    </div>
  );
};

const CLOSE = 14;
/** How far a dialog is open, 0 to 1. */
const opened = (t: number, at: number, until: number): number => Math.min(ramp(t, at, at + PACE.dialog, 0, 1, travel), 1 - ramp(t, until, until + CLOSE, 0, 1, travel));
const dim = (theme: ThemeName, p: number): string => `rgb(18 17 16 / ${(theme === "light" ? 0.34 : 0.6) * p})`;

/** The dimmed page alone, for two dialogs that follow each other: give both `scrim={false}` and put one of these behind them. */
export const Scrim = ({ theme, at, until }: { theme: ThemeName; at: number; until: number }) => {
  const t = useT();
  return t < at || t >= until + CLOSE ? null : <div style={{ position: "absolute", inset: 0, background: dim(theme, opened(t, at, until)) }} />;
};

/**
 * A question or an entry on top of the page, open from film frame `at` to `until`. The page behind goes quiet.
 * Its buttons carry the anchors `cancel` and `confirm` unless told otherwise.
 */
export const PageDialog = ({ theme, at, until = 1e9, icon, tone = "neutral", title, lines, children, cancel = "Cancel", confirm, danger, a = "dialog", scrim = true }: {
  theme: ThemeName; at: number; until?: number; icon?: string; tone?: StatusTone; title: string; lines: string[]; children?: ReactNode; cancel?: string | null; confirm: string; danger?: boolean; a?: string; scrim?: boolean;
}) => {
  const t = useT(), c = themes[theme];
  if (t < at || t >= until + CLOSE) return null;
  const p = opened(t, at, until);
  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: scrim ? dim(theme, p) : undefined }}>
      <div data-a={a} style={{ width: 500, boxSizing: "border-box", padding: "20px 22px", borderRadius: 11, background: c.elevated, boxShadow: `0 0 0 1px ${c.lineStrong}, 0 24px 60px -16px rgb(0 0 0 / 0.5)`, opacity: p, transform: `translateY(${(1 - p) * 12}px) scale(${0.985 + 0.015 * p})` }}>
        <div style={{ display: "flex", gap: 14 }}>
          {icon && <span style={{ width: 32, height: 32, flex: "none", borderRadius: 16, display: "grid", placeItems: "center", background: c.raised }}><Icon name={icon} size={17} color={toneOf(theme, tone)} /></span>}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ font: `650 15px/22px ${font.ui}`, color: c.text }}>{title}</div>
            {lines.map((l, i) => <div key={l} data-a={`line${i + 1}`} style={{ marginTop: 6, font: `450 13.5px/20px ${font.ui}`, color: c.text2 }}>{l}</div>)}
            {children}
          </div>
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
          {cancel !== null && <Button a="cancel" theme={theme} label={cancel} />}
          <Button a="confirm" theme={theme} label={confirm} look={danger ? "danger" : "primary"} />
        </div>
      </div>
    </div>
  );
};
