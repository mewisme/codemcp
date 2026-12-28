/**
 * The Telegram approval (crates/gateway/src/telegram/approvals.rs `plan` + `decision_view`) in a generic phone and chat.
 * The chat is bottom-anchored like any messenger, so the decision and its buttons are always in view.
 */
import type { CSSProperties, ReactNode } from "react";
import { Mark } from "../../brand/Brand.tsx";
import { color, font } from "../../design/tokens.ts";
import { ease, tween } from "../../design/motion.ts";
import { FILE, PROJECT } from "../../story.ts";
import { EDIT_DIGEST, EDIT_JSON, PRINCIPAL, SESSION_SCOPE, TRANSPORT } from "./data.ts";

export const PHONE_W = 468;
export const PHONE_H = 892;
/** Frame of the press on "Allow once". */
export const TAP = 590;
/** Centre of the "Allow once" button in phone coordinates. */
export const ALLOW_AT = { x: 129, y: 752 };

const bubble: CSSProperties = { borderRadius: 18, background: "#ffffff", padding: "14px 16px", boxShadow: "0 1px 2px rgba(61,57,41,0.14)", fontSize: 18.5, lineHeight: "27px", color: color.creamText };
const pre: CSSProperties = { fontFamily: font.mono, fontSize: 18, lineHeight: "25px", background: color.cream2, borderRadius: 10, padding: "8px 10px", marginTop: 8, whiteSpace: "pre-wrap", wordBreak: "break-all", fontVariantLigatures: "none" };
const button: CSSProperties = { height: 50, borderRadius: 14, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 19, fontWeight: 700 };

const SUMMARY = `File: ${FILE}\nWorkspace root index: 0\n1 edit(s)`;

function Slide({ frame, at, children }: { frame: number; at: number; children: ReactNode }) {
  const t = tween(frame, at, 24);
  if (frame < at) return null;
  return <div style={{ maxHeight: tween(frame, at, 26, 0, 600), opacity: t, transform: `translateY(${(1 - t) * 24}px)`, overflow: "hidden", flexShrink: 0 }}>{children}</div>;
}

export function Phone({ frame }: { frame: number }) {
  const pressed = tween(frame, TAP, 4) * (1 - tween(frame, TAP + 4, 14));
  const settled = tween(frame, TAP + 8, 16);
  return (
    <div style={{ width: PHONE_W, height: PHONE_H, borderRadius: 72, background: "#1c1b19", padding: 12, boxShadow: "0 60px 120px rgba(61,57,41,0.32), 0 0 0 1px rgba(61,57,41,0.35)", fontFamily: font.sans }}>
      <div style={{ position: "relative", width: "100%", height: "100%", borderRadius: 60, overflow: "hidden", background: "#eeece5", display: "flex", flexDirection: "column" }}>
        <div style={{ position: "absolute", top: 12, left: "50%", width: 112, height: 30, marginLeft: -56, borderRadius: 20, background: "#1c1b19" }} />
        <header style={{ height: 118, flexShrink: 0, display: "flex", alignItems: "flex-end", gap: 14, padding: "0 24px 14px", background: color.cream1, borderBottom: `1px solid ${color.creamLine}`, color: color.creamText }}>
          <div style={{ width: 46, height: 46, borderRadius: 23, background: color.ink, display: "flex", alignItems: "center", justifyContent: "center" }}><Mark surface="dark" size={28} /></div>
          <div>
            <div style={{ fontSize: 21, fontWeight: 750 }}>CodeMCP</div>
            <div style={{ fontSize: 18, color: color.creamText3 }}>bot · your gateway</div>
          </div>
        </header>
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 10, padding: "12px 14px 20px", overflow: "hidden" }}>
          <Slide frame={frame} at={475}>
            <div style={bubble}>
              <b>🛡 Approval needed</b>
              <br />
              <b>edit_file</b> · write · via {TRANSPORT}
              <br />📁 {PROJECT}
              <br />Caller: {PRINCIPAL}
              <div style={pre}>{SUMMARY}</div>
            </div>
          </Slide>
          <Slide frame={frame} at={492}>
            <div style={bubble}>
              <b>json</b> · path: <span style={{ fontFamily: font.mono, fontSize: 18 }}>{FILE}</span>
              <div style={pre}>{EDIT_JSON}</div>
            </div>
          </Slide>
          <Slide frame={frame} at={506}>
            {settled < 1 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={bubble}>
                  <b>🛡 edit_file</b>
                  <br />
                  <span style={{ fontFamily: font.mono, fontSize: 18 }}>{EDIT_DIGEST}</span>
                  <br />
                  <i>Expires in 4 min</i>
                  <br />
                  Session grant: “{SESSION_SCOPE}”
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <div style={{ ...button, background: "#3f7d52", color: "#fff", transform: `scale(${1 - 0.06 * pressed})`, filter: pressed ? `brightness(${1 + 0.18 * pressed})` : undefined }}>✅ Allow once</div>
                  <div style={{ ...button, background: "#ffffff", color: color.creamText, whiteSpace: "nowrap", fontSize: 18 }}>🔁 Allow for session</div>
                </div>
                <div style={{ ...button, background: "#ffffff", color: color.dangerInk }}>🚫 Deny</div>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, opacity: tween(frame, TAP + 24, 1, 1, 1) }}>
                <div style={bubble}>
                  <b>🛡 edit_file</b>
                  <br />✅ Allowed once
                </div>
                <div style={{ ...button, background: "#ffffff", color: color.creamText }}>🛡 Approvals</div>
              </div>
            )}
          </Slide>
        </div>
      </div>
    </div>
  );
}

/** A fingertip on glass: approaches, presses at TAP, lifts. Coordinates are relative to the phone. */
export function Touch({ frame }: { frame: number }) {
  const come = tween(frame, TAP - 42, 36, 0, 1, ease.swift);
  const press = tween(frame, TAP - 5, 6, 0, 1, ease.exit);
  const lift = tween(frame, TAP + 8, 16);
  const show = come * (1 - tween(frame, TAP + 14, 14));
  if (show <= 0) return null;
  const x = ALLOW_AT.x + (1 - come) * 190 + 26;
  const y = ALLOW_AT.y + (1 - come) * 230 + 10;
  const size = 92 - 14 * press + 14 * lift;
  const ripple = tween(frame, TAP, 34);
  return (
    <>
      {frame >= TAP && ripple < 1 && <div style={{ position: "absolute", left: x - 90, top: y - 90, width: 180, height: 180, borderRadius: 100, border: `4px solid ${color.accent}`, transform: `scale(${0.35 + ripple * 1.5})`, opacity: 1 - ripple }} />}
      <div style={{ position: "absolute", left: x - size / 2, top: y - size / 2, width: size, height: size, borderRadius: size, opacity: show, background: "rgba(61,57,41,0.30)", border: "3px solid rgba(255,255,255,0.92)", boxShadow: `0 ${24 - 18 * press}px ${44 - 30 * press}px rgba(61,57,41,0.45)` }} />
    </>
  );
}
