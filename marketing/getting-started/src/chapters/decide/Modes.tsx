import { beat } from "../../lib/timeline";
import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Callout, Say } from "../../ui/Type";
import { Dot, paper, PERMISSIONS, VERDICT, type Verdict } from "./kit";
import { M } from "./plan";

/** The names and short lines of the product, and what happens to Read, Write, Execute, Network and Control. */
const MODES: { name: string; line: string; does: Verdict[] }[] = [
  { name: "Read Only", line: "Search and inspect files", does: ["runs", "no", "no", "no", "no"] },
  { name: "Ask for Approval", line: "Ask before changes", does: ["runs", "asks", "asks", "asks", "asks"] },
  { name: "Auto Execute", line: "Run commands and tests", does: ["runs", "asks", "runs", "asks", "asks"] },
  { name: "Trusted Workspace", line: "Allow edits, commands and tests", does: ["runs", "runs", "runs", "asks", "asks"] },
  { name: "Full Control", line: "No approval prompts", does: ["runs", "runs", "runs", "runs", "runs"] },
];
const X0 = 96, W = 1728, COL = 640, CELL = (W - COL - 40) / 5, Y0 = 318, H = 112;

/** Every mode as one line of answers, the strictest first. The one to stay on comes forward. */
export const Modes = () => {
  const t = useT();
  if (t < M.in || t > beat("dec.modes").to) return null;
  const stay = ramp(t, M.stay, M.stay + 34, 0, 1, travel);
  const out = ramp(t, M.out, M.out + 20, 0, 1, (x) => x * x);
  return (
    <>
      <Say id="dec.modes" x={96} y={92} w={1728} />
      <div style={{ position: "absolute", inset: 0, transform: `translateY(${out * 900}px)` }}>
        {PERMISSIONS.map((p, i) => {
          const o = ramp(t, M.in + 4 + i * 3, M.in + 24 + i * 3);
          return <div key={p.name} style={{ position: "absolute", left: X0 + COL + i * CELL, top: Y0 - 72, width: CELL, textAlign: "center", opacity: o, font: `600 30px/40px ${font.title}`, color: color.ink }}>{p.name}</div>;
        })}
        {MODES.map((m, r) => {
          const p = ramp(t, M.rows[r]!, M.rows[r]! + 26), mine = r === 1 ? stay : 0, rest = r === 1 ? 0 : stay;
          if (p <= 0) return null;
          return (
            <div key={m.name} style={{ position: "absolute", left: X0 - 20 * mine, top: Y0 + r * (H + 10) - 6 * mine, width: W + 40 * mine, height: H + 12 * mine, opacity: p, transform: `translateX(${(1 - p) * -50}px)`, zIndex: r === 1 ? 2 : 1 }}>
              <div style={{ ...paper, position: "absolute", inset: 0, boxShadow: mine > 0 ? `0 0 0 ${4 * mine}px ${color.clay}, 0 30px 60px -26px rgb(80 56 36 / 0.5)` : "0 0 0 1px rgb(36 31 27 / 0.08)" }} />
              <div style={{ position: "absolute", left: 34 + 20 * mine, top: 15 + 6 * mine, opacity: 1 - 0.42 * rest }}>
                <div style={{ font: `600 36px/46px ${font.title}`, letterSpacing: "-0.02em", color: color.ink, whiteSpace: "nowrap" }}>{m.name}</div>
                <div style={{ font: `450 26px/34px ${font.ui}`, color: color.soft, whiteSpace: "nowrap" }}>{m.line}</div>
              </div>
              {m.does.map((v, i) => {
                const q = ramp(t, M.rows[r]! + 8 + i * 4, M.rows[r]! + 26 + i * 4);
                return (
                  <div key={i} style={{ position: "absolute", left: COL + i * CELL + 20 * mine, top: 14 + 6 * mine, width: CELL, display: "grid", justifyItems: "center", gap: 5, opacity: q * (1 - 0.42 * rest) }}>
                    <Dot v={v} p={0.6 + 0.4 * q} muted={v === "no"} size={46} /><span style={{ font: `550 24px/30px ${font.ui}`, color: v === "no" ? color.soft : color[VERDICT[v].tone] }}>{VERDICT[v].word}</span>
                  </div>
                );
              })}
            </div>
          );
        })}
        <Callout x={96} y={Y0 + 5 * (H + 10) + 22} from={M.where} tone={color.soft}>The default. Control Center → Access → Permissions</Callout>
      </div>
    </>
  );
};
