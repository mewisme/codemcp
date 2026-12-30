/**
 * The cover image (thumbnail, social card, video poster): the promise on the left, the moment of decision on the
 * right. The approval page is the one the film shows.
 */
import { AbsoluteFill } from "remotion";
import { Thread, Wordmark } from "../brand/Brand.tsx";
import { color, font } from "../design/tokens.ts";
import { ApprovalPage, PAGE_H, PAGE_W } from "../scenes/gate/ApprovalPage.tsx";
import { Cursor, Dither } from "../ui/kit.tsx";
import { display } from "../ui/Type.tsx";

const CARD_SCALE = 0.78;

/** `play` marks the image as a link to the video, for the READMEs. */
export function Cover({ play = false }: { play?: boolean }) {
  return (
    <AbsoluteFill style={{ background: color.ink, overflow: "hidden" }}>
      <AbsoluteFill style={{ background: "radial-gradient(1100px 900px at 76% 52%, rgba(217,119,87,0.46), transparent 68%), radial-gradient(900px 700px at 0% 0%, rgba(217,119,87,0.12), transparent 70%)" }} />
      <Thread d="M -40 912 L 660 912 C 800 912 790 706 918 694" progress={1} width={7} />
      <div style={{ position: "absolute", left: 912, top: 140, width: PAGE_W * CARD_SCALE, height: PAGE_H * CARD_SCALE, perspective: 2600 }}>
        <div style={{ width: PAGE_W, height: PAGE_H, transformOrigin: "0 0", transform: `scale(${CARD_SCALE}) rotateY(-9deg) rotateX(3deg) rotateZ(-1.5deg)`, borderRadius: 26, overflow: "hidden", boxShadow: "0 60px 140px rgba(0,0,0,0.65), 0 0 0 1px rgba(236,234,225,0.25), 0 0 90px rgba(217,119,87,0.35)" }}>
          <ApprovalPage state={{ secondsLeft: 278, oldHit: 1, newHit: 1, focus: 0 }} />
        </div>
      </div>
      <span style={{ position: "absolute", left: 918 - 15, top: 694 - 15, width: 30, height: 30, borderRadius: 30, background: "#fff1ea", boxShadow: `0 0 34px 12px ${color.accent}` }} />
      {/* The page's own button, lifted out and enlarged: the one thing to read at thumbnail size. */}
      <div style={{ position: "absolute", left: 1362, top: 718, width: 494, height: 140, borderRadius: 30, background: color.accentFill, color: "#ffffff", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: font.sans, fontWeight: 750, fontSize: 64, letterSpacing: "-0.02em", transform: "rotate(-1.5deg)", boxShadow: "0 40px 80px rgba(0,0,0,0.55), 0 0 0 4px rgba(254,253,248,0.9), 0 0 110px rgba(217,119,87,0.75)" }}>
        Allow once
      </div>
      <Cursor x={1762} y={830} press={0.42} scale={3.1} />
      {play && (
        <div style={{ position: "absolute", left: 960 - 105, top: 540 - 105, width: 210, height: 210, borderRadius: 210, background: "rgba(18,17,16,0.88)", boxShadow: `0 0 0 6px ${color.cream}, 0 30px 80px rgba(0,0,0,0.5)`, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <svg width={90} height={90} viewBox="0 0 24 24">
            <path d="M7 4 L20 12 L7 20 Z" fill={color.cream} stroke={color.cream} strokeWidth={2} strokeLinejoin="round" />
          </svg>
        </div>
      )}

      <Wordmark surface="dark" width={360} style={{ position: "absolute", left: 104, top: 104 }} />
      <div style={{ position: "absolute", left: 104, top: 312 }}>
        <div style={{ ...display, fontSize: 152, fontWeight: 800, whiteSpace: "nowrap" }}>Let AI in.</div>
        <div style={{ ...display, fontSize: 152, fontWeight: 800, whiteSpace: "nowrap" }}>
          Keep the
          <br />
          <span style={{ color: color.accent }}>keys.</span>
        </div>
      </div>
      <div style={{ position: "absolute", left: 108, top: 958, fontFamily: font.sans, fontWeight: 650, fontSize: 34, color: color.text2, whiteSpace: "nowrap" }}>
        Your AI, in your VS Code project. Every change waits for you.
      </div>
      <Dither />
    </AbsoluteFill>
  );
}
