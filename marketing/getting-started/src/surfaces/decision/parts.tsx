import type { CSSProperties, ReactNode } from "react";
import { interpolateColors } from "remotion";
import { font, themes, type ThemeName } from "../../lib/design";
import { CLOCK, useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Mark } from "../../ui/Mark";
import { useTouch } from "../../ui/pointer";

/** The page answers when the mouse button comes up, 100 ms after the click. */
const RELEASE = 6;
export const isSent = (t: number, decidedAt: number | undefined): boolean => decidedAt !== undefined && t >= decidedAt + RELEASE;

/** The margin gives way in a narrow editor. */
const PAD = "max(24px, min(40px, 5%))";

export const row = (gap: number): CSSProperties => ({ display: "flex", alignItems: "center", gap });

/** The clock of the product; the icon font draws a history arrow under that name. */
const Clock = ({ size }: { size: number }) => <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.1} strokeLinecap="round" strokeLinejoin="round" style={{ flex: "none" }}><circle cx={8} cy={8} r={6.4} /><path d="M8 4.2V8.3L10.6 9.8" /></svg>;

/** Header, scrolling content and a footer that never scrolls away: the frame of every decision page. */
export const Page = ({ theme, name, workspace, title, titleAnchor, lead, sent, scroll = 0, footer, children }: {
  theme: ThemeName; name: string; workspace: string; title: string; titleAnchor?: string; lead: string; sent: boolean; scroll?: number; footer: ReactNode; children: ReactNode;
}) => {
  const c = themes[theme];
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", overflow: "hidden", background: c.bg, color: c.text, font: `400 13px/20px ${font.ui}`, fontVariantLigatures: "none", wordSpacing: "0.06em" }}>
      <div style={{ ...row(9), flex: "none", height: 42, padding: "0 24px", borderBottom: `1px solid ${c.line}` }}>
        <Mark size={20} fill={c.accent} />
        <span data-a="tool" style={{ fontWeight: 600 }}>{name}</span>
        <span data-a="workspace" style={{ marginLeft: "auto", color: c.text2 }}>{workspace}</span>
      </div>
      <div data-crop style={{ flex: 1, minHeight: 0, overflow: "hidden", position: "relative" }}>
        <div style={{ position: "absolute", left: 0, right: 0, top: -scroll, padding: `24px ${PAD}`, display: "flex", justifyContent: "center" }}>
          <div style={{ width: "100%", maxWidth: 856, display: "flex", flexDirection: "column", gap: 16 }}>
            <div>
              <div style={{ ...row(16), justifyContent: "space-between" }}>
                <span data-a={titleAnchor ?? "title"} style={{ font: `650 20px/27px ${font.ui}`, letterSpacing: "-0.012em" }}>{title}</span>
                <span data-a="state" style={{ ...row(7), flex: "none", color: sent ? c.success : c.warning }}>{sent ? <Icon name="check" size={16} /> : <Clock size={16} />}{sent ? "Decision sent" : "Awaiting decision"}</span>
              </div>
              <div data-a="lead" style={{ marginTop: 12 }}>{lead}</div>
            </div>
            {children}
          </div>
        </div>
      </div>
      <div data-a="footer" style={{ flex: "none", padding: `17px ${PAD} 15px`, borderTop: `1px solid ${c.line}`, background: c.bg, display: "flex", justifyContent: "center" }}>
        <div style={{ width: "100%", maxWidth: 912 }}>{footer}</div>
      </div>
    </div>
  );
};

const twoDigits = (n: number): string => String(n).padStart(2, "0");
/** What is certain until the decision, and how long the page still waits. */
export const Waiting = ({ theme, note, openedAt, seconds }: { theme: ThemeName; note: string; openedAt: number; seconds: number }) => {
  const c = themes[theme];
  const left = Math.max(0, Math.min(seconds, seconds - Math.floor((useT() - openedAt) / CLOCK)));
  return (
    <>
      <div data-a="unchanged" style={{ ...row(7), color: c.text2 }}><Icon name="lock" size={15} />{note}</div>
      <div data-a="expires" style={{ ...row(7), color: c.text2, fontSize: 12 }}>
        <Clock size={15} />
        <span style={{ textWrap: "balance", lineHeight: "17px" }}>Expires in <b style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{Math.floor(left / 60)} min {twoDigits(left % 60)} s</b>. After that this request is denied.</span>
      </div>
    </>
  );
};

/** An answer. `focus` is the default focus of the page, which only Deny has. */
export const Answer = ({ a, theme, look, disabled, focus, children }: { a: string; theme: ThemeName; look: "danger" | "plain" | "main"; disabled: boolean; focus?: boolean; children: string }) => {
  const c = themes[theme];
  const touch = useTouch(disabled ? undefined : a);
  const lift = touch.down ? 0.24 : touch.hover ? 0.12 : 0;
  const base = look === "main" ? c.fill : look === "plain" ? c.raised : c.bg;
  return (
    <span data-a={a} style={{
      display: "inline-flex", alignItems: "center", justifyContent: "center", height: 32, padding: "0 14px", borderRadius: 7, whiteSpace: "nowrap", fontWeight: look === "main" ? 600 : 550,
      background: interpolateColors(lift, [0, 1], [base, theme === "light" ? "#000000" : "#FFFFFF"]), color: look === "main" ? c.onFill : look === "danger" ? c.danger : c.text,
      boxShadow: `${look === "main" ? "" : `inset 0 0 0 1px ${c.lineStrong}`}${focus && !disabled ? `${look === "main" ? "" : ", "}0 0 0 2px ${c.bg}, 0 0 0 4px ${c.accent}` : ""}` || "none",
      opacity: disabled ? 0.5 : 1, transform: `translateY(${touch.down ? 1 : 0}px)`,
    }}>{children}</span>
  );
};

export interface Fact { a?: string; label: string; value: string; strong?: boolean }
export const Facts = ({ theme, facts }: { theme: ThemeName; facts: Fact[] }) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
    {facts.map((f) => (
      <div key={f.label} data-a={f.a} style={{ display: "grid", gridTemplateColumns: "156px minmax(0, 1fr)" }}>
        <span style={{ color: themes[theme].text2 }}>{f.label}</span><span data-a={f.a && `${f.a}Value`} style={{ justifySelf: "start", fontWeight: f.strong ? 600 : undefined, overflowWrap: "anywhere" }}>{f.value}</span>
      </div>
    ))}
  </div>
);

/** A closed disclosure. */
export const Disclosure = ({ theme, children }: { theme: ThemeName; children: string }) => (
  <div style={{ ...row(4), color: themes[theme].text2 }}><span style={{ fontSize: 9, width: 10 }}>▶</span>{children}</div>
);

/** What an answer means, at the end of every decision page. */
export const Scope = ({ theme, text }: { theme: ThemeName; text?: string }) => (
  <div data-a="scope">
    <div style={{ font: `600 12px/18px ${font.ui}`, color: themes[theme].text2 }}>Decision scope</div>
    {text && <div style={{ marginTop: 3 }}>{text}</div>}
    <div style={{ marginTop: 3, color: themes[theme].text2 }}>Closing this tab, pressing Escape or letting the request expire denies it.</div>
  </div>
);

