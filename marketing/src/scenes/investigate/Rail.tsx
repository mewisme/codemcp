/** The call rail: one card per real CodeMCP tool, each fed by the thread running down the spine. */
import { ease, springAt, tween } from "../../design/motion.ts";
import { color, font, shadow } from "../../design/tokens.ts";
import { FILE } from "../../story.ts";
import { Icon } from "../../ui/kit.tsx";
import { DIAG, DIVE, OUTPUT, READ, REFS, SEARCH, TEST } from "./timing.ts";

const CALLS = [
  { tool: "search_text", detail: '"idempotencyKey"', result: "6 matches · 3 files", at: SEARCH, done: SEARCH + 62 },
  { tool: "read_file", detail: FILE, result: "the editor's own buffer", at: READ, done: READ + 36 },
  { tool: "find_references", detail: "chargeOrder", result: "3 references", at: REFS, done: REFS + 24 },
  { tool: "get_diagnostics", detail: "checkout", result: "0 problems", at: DIAG, done: DIAG + 22 },
  { tool: "test_run", detail: "test/charge.test.ts", result: "1 failed", at: TEST, done: OUTPUT[1] },
] as const;

const X = 118;
const W = 372;
const TOP = 196;
const H = 122;
const STEP = 140;
const SPINE = 96;

export function Rail({ f }: { f: number }) {
  const leave = tween(f, DIVE, 18, 0, 1, ease.exit);
  if (f < SEARCH - 20 || leave >= 1) return null;
  const header = tween(f, SEARCH - 20, 24);
  // The spine grows to the node of the latest call.
  const reach = CALLS.reduce((y, call) => y + STEP * tween(f, call.at - 14, 14, 0, 1, ease.swift), TOP + H / 2 - STEP);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: 1 - leave, transform: `translateX(${-leave * 140}px)` }}>
      <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 640, background: `linear-gradient(90deg, rgba(18,17,16,0.94) 70%, rgba(18,17,16,0))`, opacity: header }} />
      <div style={{ position: "absolute", left: X, top: TOP - 58, opacity: header, display: "flex", alignItems: "center", gap: 12, fontFamily: font.sans, fontWeight: 700, fontSize: 22, color: color.text2 }}>
        <Icon name="tools" size={22} style={{ color: color.accent }} />
        CodeMCP tool calls
      </div>
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
        <path d={`M ${SPINE} ${TOP - 58} L ${SPINE} ${Math.max(TOP - 58, reach)}`} stroke={color.accent} strokeWidth={3} strokeLinecap="round" opacity={header} />
        {CALLS.map((call, i) => {
          const y = TOP + i * STEP + H / 2;
          const stub = tween(f, call.at, 10);
          if (f < call.at) return null;
          return (
            <g key={call.tool}>
              <path d={`M ${SPINE} ${y} L ${SPINE + (X - SPINE) * stub} ${y}`} stroke={color.accent} strokeWidth={3} />
              <circle cx={SPINE} cy={y} r={7} fill={f < call.done ? "#fff1ea" : color.accent} />
            </g>
          );
        })}
      </svg>
      {CALLS.map((call, i) => {
        const enter = springAt(f, call.at + 6, "snappy");
        if (enter <= 0) return null;
        const running = f < call.done;
        const failed = call.tool === "test_run" && !running;
        const tint = running ? color.accent : failed ? color.danger : color.success;
        const flash = Math.max(0, 1 - Math.abs(f - call.done - 4) / 14);
        return (
          <div key={call.tool} style={{ position: "absolute", left: X, top: TOP + i * STEP, width: W, height: H, boxSizing: "border-box", padding: "16px 20px", borderRadius: 14, background: color.surface1, boxShadow: `${shadow.float}, 0 0 0 ${1 + flash}px ${running || flash > 0 ? tint : color.lineStrong}`, opacity: Math.min(1, enter), transform: `translateX(${(1 - enter) * -60}px)`, fontFamily: font.mono, whiteSpace: "nowrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 23, fontWeight: 700, color: color.text }}>
              <Icon name={running ? "loading" : failed ? "close" : "check"} size={23} style={{ color: tint, transform: running ? `rotate(${f * 9}deg)` : undefined }} />
              {call.tool}
              {call.tool === "test_run" && (
                <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6, padding: "3px 10px", borderRadius: 20, background: "rgba(123,192,143,0.15)", color: color.success, fontFamily: font.sans, fontSize: 18 }}>
                  <Icon name="shield" size={17} />
                  allowed
                </span>
              )}
            </div>
            <div style={{ marginTop: 10, fontSize: 19, color: color.text2 }}>{call.detail}</div>
            <div style={{ marginTop: 6, fontSize: 18, color: failed ? color.danger : color.text3, fontFamily: font.sans, fontWeight: 600, opacity: tween(f, call.done, 10) }}>{call.result}</div>
          </div>
        );
      })}
    </div>
  );
}
