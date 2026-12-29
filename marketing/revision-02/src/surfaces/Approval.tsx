import { Fragment, type CSSProperties, type ReactNode } from "react";
import { Easing, interpolateColors } from "remotion";
import request from "../../demo/captured/approval.json" with { type: "json" };
import { FPS, T } from "../lib/timeline";
import { font, ramp } from "../lib/tokens";
import { Icon, Mark } from "./approval/icons";
import { BUTTONS, COLUMN, EDGE, FOOTER_TOP, HEIGHT, WIDTH, type Rect } from "./approval/layout";
import { HOVER_FROM, Pointer } from "./approval/pointer";
import { ds, vs } from "./approval/theme";

export { ALLOW_BUTTON } from "./approval/layout";

/** The gateway gives a client that can wait 10 minutes, counted from the call. */
const EXPIRES_SECONDS = 600;
/** The mouse button goes down on the cue and up 100 ms later; the page answers the release. */
const RELEASE = T.allow + 6;

const CODE = JSON.stringify(request, null, 2).split("\n");

const twoDigits = (n: number): string => String(n).padStart(2, "0");
function timeLeft(f: number): string {
  const s = Math.ceil(EXPIRES_SECONDS - Math.max(0, f - T.callEdit) / FPS);
  return `${Math.floor(s / 60)} min ${twoDigits(s % 60)} s`;
}

/** The product's colouring of this block: strings (keys too) in the theme's string colour, the rest plain. */
function CodeLine({ text }: { text: string }) {
  return text.split(/("(?:[^"\\]|\\.)*")/).map((part, i) => (i % 2 === 1 ? <span key={i} style={{ color: vs.string }}>{part}</span> : part));
}

const row = (gap: number): CSSProperties => ({ display: "flex", alignItems: "center", gap });

function Tabs() {
  return (
    <div style={{ height: 54, display: "flex", background: vs.tabs, boxShadow: `inset 0 -1px ${vs.tabsLine}` }}>
      <div style={{ ...row(12), padding: "0 20px 0 22px", background: vs.tab, borderRight: `1px solid ${vs.tabsLine}`, boxShadow: `inset 0 2px ${vs.tabTop}`, fontSize: 23, color: vs.ui }}>
        <Mark variant="outline" size={27} />
        CodeMCP approval
        <svg width={20} height={20} viewBox="0 0 20 20" stroke={vs.ui} strokeWidth={1.7} style={{ marginLeft: 6 }}><path d="M4 4 16 16M16 4 4 16" /></svg>
      </div>
    </div>
  );
}

function CodeBlock({ sent }: { sent: boolean }) {
  return (
    <div style={{ marginTop: 22, border: `1px solid ${vs.widgetLine}`, borderRadius: 11, background: vs.codeBlock, overflow: "hidden" }}>
      <div style={{ ...row(14), height: 54, padding: "0 20px 0 22px", borderBottom: `1px solid ${vs.widgetLine}`, color: vs.ui, fontSize: 22 }}>
        <Icon name="code" size={27} />
        <span style={{ flex: 1, fontWeight: 600 }}>Exact edits as requested</span>
        <span style={{ display: "grid", placeItems: "center", width: 42, height: 42, borderRadius: 9, background: vs.pressed }}><Icon name="wrap" size={25} /></span>
        <span style={{ ...row(10), marginLeft: 14, fontWeight: 500 }}><Icon name="copy" size={25} />Copy</span>
        <span style={{ ...row(10), marginLeft: 20, fontWeight: 500, opacity: sent ? 0.5 : 1 }}><Icon name="external" size={25} />Open in Editor</span>
      </div>
      <div style={{ padding: "13px 22px 14px", fontFamily: font.mono, fontSize: 25, lineHeight: "37px", fontVariantLigatures: "none", color: vs.ui, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {CODE.map((text, i) => (
          <div key={i} style={{ position: "relative", paddingLeft: "4ch" }}>
            <span style={{ position: "absolute", left: 0, width: "3ch", textAlign: "right", color: vs.lineNumber }}>{i + 1}</span>
            <CodeLine text={text} />
          </div>
        ))}
      </div>
    </div>
  );
}

const FACTS = [["Requested by", "openai-tunnel via openai-tunnel"], ["File", request.path]] as const;

function PageButton({ at, disabled, style, children }: { at: Rect; disabled: boolean; style: CSSProperties; children: ReactNode }) {
  return (
    <div style={{ position: "absolute", left: at.x, top: at.y, width: at.w, height: at.h, display: "grid", placeItems: "center", borderRadius: 10, border: "2px solid transparent", backgroundClip: "padding-box", fontSize: 25, fontWeight: 500, whiteSpace: "nowrap", opacity: disabled ? 0.5 : 1, ...style }}>
      {children}
    </div>
  );
}

/** Tailwind's `transition-colors`: 150 ms on its default curve. */
const hoverEase = Easing.bezier(0.4, 0, 0.2, 1);

function Footer({ f, sent }: { f: number; sent: boolean }) {
  // A disabled button takes no pointer, so its colour returns to rest.
  const hover = ramp(f, HOVER_FROM, HOVER_FROM + 9, 0, 1, hoverEase) - ramp(f, RELEASE, RELEASE + 9, 0, 1, hoverEase);
  const denyFocused = f < T.allow;
  return (
    <>
      <div style={{ position: "absolute", left: 0, right: 0, top: FOOTER_TOP, height: 1, background: ds.line }} />
      <div style={{ position: "absolute", left: EDGE, top: BUTTONS.allow.y - 5, color: ds.text3 }}>
        <div style={{ ...row(11), height: 34 }}><Icon name="lock" size={26} />No changes applied</div>
        <div style={{ ...row(11), height: 34, fontSize: 22 }}>
          <Icon name="clock" size={26} />
          <span>Expires in <b style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{timeLeft(f)}</b>. After that this request is denied.</span>
        </div>
      </div>
      <PageButton at={BUTTONS.deny} disabled={sent} style={{ borderColor: ds.lineStrong, color: ds.danger, outline: denyFocused ? `4px solid ${ds.fill}` : undefined, outlineOffset: 2 }}>Deny</PageButton>
      <PageButton at={BUTTONS.session} disabled={sent} style={{ borderColor: ds.lineStrong, background: ds.surface2, color: ds.text }}>Allow for this session</PageButton>
      <PageButton at={BUTTONS.allow} disabled={sent} style={{ background: interpolateColors(hover, [0, 1], [ds.fill, ds.fillHover]), color: ds.onFill }}>Allow once</PageButton>
    </>
  );
}

/** The approval page of `edit_file`, as an editor tab. */
export function Approval({ f }: { f: number }) {
  const sent = f >= RELEASE;
  return (
    <div style={{ position: "relative", width: WIDTH, height: HEIGHT, overflow: "hidden", borderRadius: 22, background: ds.bg, color: ds.text, fontFamily: font.ui, fontSize: 24, lineHeight: "34px", WebkitFontSmoothing: "antialiased" }}>
      <Tabs />
      <div style={{ ...row(16), height: 64, padding: `0 ${EDGE}px`, borderBottom: `1px solid ${ds.line}` }}>
        <Mark variant="regular" size={33} />
        <span style={{ fontWeight: 600, wordSpacing: "0.12em" }}>CodeMCP · edit_file</span>
        <span style={{ marginLeft: "auto", color: ds.text3 }}>checkout</span>
      </div>
      <div style={{ width: COLUMN, margin: "0 auto", paddingTop: 28 }}>
        <div style={{ ...row(0), justifyContent: "space-between" }}>
          <span style={{ fontSize: 40, fontWeight: 650, lineHeight: "50px", letterSpacing: "-0.015em" }}>Review file change</span>
          <span style={{ ...row(11), color: ds.warning }}><Icon name={sent ? "check" : "clock"} />{sent ? "Decision sent" : "Awaiting decision"}</span>
        </div>
        <div style={{ marginTop: 10 }}>A client wants to change files in the active workspace.</div>
        <CodeBlock sent={sent} />
        <div style={{ marginTop: 22, display: "grid", gridTemplateColumns: "210px 1fr", rowGap: 6 }}>
          {FACTS.map(([label, value]) => <Fragment key={label}><span style={{ color: ds.text3 }}>{label}</span><span>{value}</span></Fragment>)}
        </div>
        <div style={{ marginTop: 20, fontSize: 22, fontWeight: 600, lineHeight: "30px", color: ds.text3 }}>Decision scope</div>
        <div style={{ marginTop: 2 }}>Allow once applies only to this request. Denying it leaves the workspace unchanged.</div>
      </div>
      <Footer f={f} sent={sent} />
      <Pointer f={f} />
    </div>
  );
}
