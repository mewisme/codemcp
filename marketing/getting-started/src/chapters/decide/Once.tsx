import { beat } from "../../lib/timeline";
import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Say } from "../../ui/Type";
import { Dot, VERDICT, type Verdict } from "./kit";
import { O } from "./plan";

interface Call { after: number; text: string; v: Verdict; word: string }
const LANES: { at: number; name: string; look: "deny" | "plain" | "main"; line: string; calls: Call[] }[] = [
  { at: O.deny, name: "Deny", look: "deny", line: "Nothing changes", calls: [{ after: 14, text: "npm test", v: "no", word: "Refused" }] },
  { at: O.once, name: "Allow once", look: "main", line: "This request", calls: [{ after: 14, text: "npm test", v: "runs", word: "Runs" }, { after: 34, text: "npm test", v: "asks", word: "Asks again" }] },
  { at: O.session, name: "Allow for this session", look: "plain", line: "Matching requests", calls: [{ after: 14, text: "npm test", v: "runs", word: "Runs" }, { after: 36, text: "npm test", v: "runs", word: "Runs" }, { after: 62, text: "npm start", v: "asks", word: "Asks: not the same" }] },
];
const Y = [286, 452, 618] as const, X = 640, STEP = 392;

/** Each answer as a lane: which of the requests that follow get through. Below them, the permission that no answer adds. */
export const Once = () => {
  const t = useT();
  if (t < beat("dec.once").from) return null;
  const out = (k: number) => ramp(t, O.out + k, O.out + k + 14, 0, 1, (x) => x * x) * 1000;
  const hour = ramp(t, O.session + 20, O.missing - 10, 0, 1, (x) => x);
  const m = ramp(t, O.missing, O.missing + 40, 0, 1, travel), shut = ramp(t, O.closed, O.closed + 10);
  return (
    <>
      <Say id="dec.once" x={96} y={92} w={1700} to={O.out + 12} />
      {LANES.map((l, k) => {
        const p = ramp(t, l.at, l.at + 26);
        if (p <= 0) return null;
        return (
          <div key={l.name} style={{ position: "absolute", left: 96, top: Y[k], width: 1728, height: 140, opacity: p, transform: `translateY(${out(k)}px)` }}>
            <span style={{ position: "absolute", left: 0, top: 0, height: 72, padding: "0 30px", borderRadius: 13, display: "flex", alignItems: "center", font: `600 32px/40px ${font.ui}`, whiteSpace: "nowrap", color: l.look === "main" ? "#fff" : l.look === "deny" ? color.red : color.ink, background: l.look === "main" ? color.clayFill : color.paper, boxShadow: l.look === "main" ? "none" : `inset 0 0 0 2px ${color.lineStrong}`, transform: `translateX(${(1 - p) * -30}px)` }}>{l.name}</span>
            <span style={{ position: "absolute", left: 2, top: 82, font: `450 28px/36px ${font.ui}`, color: color.soft }}>{l.line}</span>
            <div style={{ position: "absolute", left: 460, top: 35, width: 1268 * p, height: 3, background: color.lineStrong }} />
            {l.calls.map((c, i) => {
              const q = ramp(t, l.at + c.after, l.at + c.after + 26, 0, 1, travel), v = ramp(t, l.at + c.after + 24, l.at + c.after + 38);
              return (
                <div key={i} style={{ position: "absolute", left: X - 96 + i * STEP - (1 - q) * 170, top: 0, opacity: Math.min(1, q * 2.5) }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 14, height: 72, width: 300, boxSizing: "border-box", padding: "0 24px", borderRadius: 36, background: color.paper, boxShadow: `inset 0 0 0 ${2 + v}px ${v > 0.5 ? color[VERDICT[c.v].tone] : color.lineStrong}`, font: `500 29px/38px ${font.mono}`, letterSpacing: "-0.02em", color: color.ink }}><Icon name="terminal" size={28} color={color.soft} />{c.text}</span>
                  <span style={{ position: "absolute", left: 241, top: 13, opacity: v }}><Dot v={c.v} p={0.6 + 0.4 * v} size={46} /></span>
                  <span style={{ position: "absolute", left: 26, top: 82, opacity: v, font: `600 28px/36px ${font.ui}`, color: color[VERDICT[c.v].tone], whiteSpace: "nowrap" }}>{c.word}</span>
                </div>
              );
            })}
            {k === 2 && (
              <div style={{ position: "absolute", left: X - 96, top: 130, width: 1184, display: "flex", alignItems: "center", gap: 18, font: `500 26px/34px ${font.ui}`, color: color.soft, whiteSpace: "nowrap" }}>
                <div style={{ flex: 1, height: 8, borderRadius: 4, background: color.boneDeep }}><div style={{ width: `${hour * 100}%`, height: 8, borderRadius: 4, background: color.clay }} /></div>one hour at most
              </div>
            )}
          </div>
        );
      })}
      {m > 0 && (
        <div style={{ position: "absolute", left: 96, top: 826, width: 1728, height: 184, borderRadius: 20, background: color.ink, color: "#fff", transform: `translateY(${(1 - m) * 320 + out(4)}px)`, overflow: "hidden" }}>
          <div style={{ position: "absolute", left: 44, top: 38, display: "flex", alignItems: "center", gap: 20, font: `600 44px/54px ${font.title}`, letterSpacing: "-0.02em", whiteSpace: "nowrap" }}><Icon name="key" size={44} color="#D97757" />Missing permission? Reconnect to add it.</div>
          <div style={{ position: "absolute", left: 108, top: 100, font: `450 30px/40px ${font.ui}`, color: "#BBB8AE", whiteSpace: "nowrap" }}>No approval adds it.</div>
          <div style={{ position: "absolute", right: 92, top: 48, width: 460, height: 88 }}>
            <span style={{ position: "absolute", left: 0 - (1 - ramp(t, O.missing + 26, O.closed, 0, 1, travel)) * 60, top: 8, height: 72, width: 270, boxSizing: "border-box", padding: "0 24px", borderRadius: 36, display: "flex", alignItems: "center", gap: 14, background: "#33302B", boxShadow: `inset 0 0 0 3px ${shut > 0.5 ? "#F08579" : "#5C564E"}`, font: `500 29px/38px ${font.ui}` }}><Icon name="globe" size={28} color="#BBB8AE" />Network</span>
            <div style={{ position: "absolute", left: 300, top: -48, width: 16, height: 184, background: shut > 0.5 ? "#F08579" : "#5C564E" }} />
            <span style={{ position: "absolute", left: 352, top: 24, display: "flex", alignItems: "center", gap: 10, opacity: shut, font: `600 28px/38px ${font.ui}`, color: "#F08579", whiteSpace: "nowrap" }}><Icon name="close" size={28} />Refused</span>
          </div>
        </div>
      )}
    </>
  );
};
