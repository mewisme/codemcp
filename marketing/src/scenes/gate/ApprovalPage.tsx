/**
 * The extension's "Review file change" approval page (webview/approval/DecisionPage.tsx + console.css, light theme),
 * rebuilt at 1180×888 so its text stays readable on screen.
 */
import type { CSSProperties, ReactNode } from "react";
import { Mark } from "../../brand/Brand.tsx";
import { color, font } from "../../design/tokens.ts";
import { Icon } from "../../ui/kit.tsx";
import { FILE, PROJECT } from "../../story.ts";
import { EDIT_JSON, PRINCIPAL, SESSION_SCOPE, TRANSPORT } from "./data.ts";

export const PAGE_W = 1180;
export const PAGE_H = 888;

const c = {
  bg: "#fefdf8",
  surface: "#f7f6f0",
  text: "#1f1e1b",
  text2: "#57554e",
  text3: "#6b685f",
  line: "rgba(61,57,41,0.12)",
  lineStrong: "rgba(61,57,41,0.22)",
  fill: "#a94626",
  danger: "#b3362b",
  warning: "#855800",
};

export interface PageState {
  /** Pixels the content region has scrolled. */
  scroll?: number;
  /** 0..1 emphasis on the removed and added strings of the request. */
  oldHit?: number;
  newHit?: number;
  /** 0..1 focus ring of Deny. */
  focus?: number;
  /** Seconds left on the countdown. */
  secondsLeft: number;
}

const btn: CSSProperties = { height: 52, display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "0 24px", borderRadius: 10, fontSize: 20, fontWeight: 650, whiteSpace: "nowrap" };

function JsonLine({ text, hit, tone }: { text: string; hit: number; tone: "old" | "new" | null }) {
  const bg = tone === "old" ? `rgba(179,54,43,${0.13 * hit})` : tone === "new" ? `rgba(47,122,70,${0.14 * hit})` : "transparent";
  const bar = tone === "old" ? "#b3362b" : tone === "new" ? "#2f7a46" : "transparent";
  const key = /^(\s*)("\w+")(:)(.*)$/.exec(text);
  return (
    <div style={{ background: bg, boxShadow: hit > 0 && tone ? `inset 4px 0 0 ${bar}` : undefined, whiteSpace: "pre-wrap", wordBreak: "break-all", paddingLeft: 8 }}>
      {key ? (
        <>
          {key[1]}<span style={{ color: "#9c4a2c" }}>{key[2]}</span>{key[3]}<span style={{ color: "#4d6b2f" }}>{key[4]}</span>
        </>
      ) : text}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "240px 1fr", columnGap: 16, lineHeight: "30px" }}>
      <span style={{ color: c.text3 }}>{label}</span>
      <span>{children}</span>
    </div>
  );
}

export function ApprovalPage({ state }: { state: PageState }) {
  const { scroll = 0, oldHit = 0, newHit = 0, focus = 1, secondsLeft } = state;
  const lines = EDIT_JSON.split("\n");
  const min = Math.floor(secondsLeft / 60);
  const sec = String(secondsLeft % 60).padStart(2, "0");
  return (
    <div style={{ width: PAGE_W, height: PAGE_H, background: c.bg, color: c.text, fontFamily: font.sans, fontSize: 20, display: "flex", flexDirection: "column" }}>
      <header style={{ height: 68, flexShrink: 0, display: "flex", alignItems: "center", gap: 14, padding: "0 36px", borderBottom: `1px solid ${c.line}` }}>
        <Mark surface="light" size={28} />
        <span style={{ fontWeight: 700 }}>CodeMCP · edit_file</span>
        <span style={{ marginLeft: "auto", color: c.text3 }}>{PROJECT}</span>
      </header>
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden", position: "relative" }}>
        <div style={{ position: "absolute", left: 40, right: 40, top: 28 - scroll, display: "flex", flexDirection: "column", gap: 20 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <h1 style={{ margin: 0, fontSize: 36, fontWeight: 700, letterSpacing: "-0.015em" }}>Review file change</h1>
            <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8, color: c.warning, fontWeight: 600 }}>
              <Icon name="history" size={20} />Awaiting decision
            </span>
          </div>
          <p style={{ margin: 0 }}>A client wants to change files in the active workspace.</p>
          <div style={{ borderRadius: 14, border: `1px solid ${c.line}`, background: c.surface, overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 18px", borderBottom: `1px solid ${c.line}`, fontSize: 19, fontWeight: 650 }}>
              <span>Exact edits as requested</span>
              <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8, color: c.text2, fontWeight: 600 }}><Icon name="go-to-file" size={19} />Open in Editor</span>
            </div>
            <div style={{ fontFamily: font.mono, fontSize: 18.5, lineHeight: "29px", fontVariantLigatures: "none", padding: "10px 12px 10px 0" }}>
              {lines.map((line, i) => {
                const tone = line.includes('"oldText"') ? "old" : line.includes('"newText"') ? "new" : null;
                return (
                  <div key={i} style={{ display: "flex" }}>
                    <span style={{ width: 52, flexShrink: 0, textAlign: "right", paddingRight: 10, color: "#9b988e" }}>{i + 1}</span>
                    <div style={{ flex: 1, minWidth: 0 }}><JsonLine text={line} tone={tone} hit={tone === "old" ? oldHit : tone === "new" ? newHit : 0} /></div>
                  </div>
                );
              })}
            </div>
          </div>
          <div style={{ border: `1px solid ${c.line}`, borderRadius: 14, background: c.surface, padding: "16px 20px", display: "flex", flexDirection: "column", gap: 6 }}>
            <Fact label="Requested by">{PRINCIPAL} via {TRANSPORT}</Fact>
            <Fact label="Workspace">{PROJECT} — Local</Fact>
            <Fact label="File">{FILE}</Fact>
            <Fact label="Workspace root index">0</Fact>
          </div>
          <p style={{ margin: 0 }}>1 edit(s)</p>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ color: c.text3, fontSize: 18, fontWeight: 650 }}>Decision scope</div>
            <div>Allow once applies only to this request. Denying it leaves the workspace unchanged.</div>
            <div style={{ color: c.text3 }}>Closing this tab, pressing Escape or letting the request expire denies it.</div>
          </div>
        </div>
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 40, background: `linear-gradient(transparent, ${c.bg})` }} />
      </div>
      <footer style={{ flexShrink: 0, padding: "18px 40px 18px", borderTop: `1px solid ${c.line}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, color: c.text2, fontSize: 18 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 10, fontWeight: 700, color: c.text }}><Icon name="lock" size={19} />No changes applied</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
              <Icon name="history" size={19} />
              <span>Expires in <b style={{ fontVariantNumeric: "tabular-nums", color: c.text }}>{min} min {sec} s</b>.</span>
            </span>
            <span style={{ paddingLeft: 29 }}>After that this request is denied.</span>
          </div>
          <div style={{ marginLeft: "auto", display: "flex", gap: 14 }}>
            <span style={{ ...btn, color: c.danger, border: `1.5px solid ${c.lineStrong}`, boxShadow: `0 0 0 ${3 * focus}px ${c.bg}, 0 0 0 ${6 * focus}px ${c.fill}` }}>Deny</span>
            <span style={{ ...btn, background: c.surface, border: `1.5px solid ${c.lineStrong}` }}>Allow for this session</span>
            <span style={{ ...btn, background: c.fill, color: "#fff" }}>Allow once</span>
          </div>
        </div>
        <div style={{ textAlign: "right", color: color.creamText3, fontSize: 18, marginTop: 10 }}>{SESSION_SCOPE}</div>
      </footer>
    </div>
  );
}
