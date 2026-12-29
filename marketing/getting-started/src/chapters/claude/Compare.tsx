import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { CODE } from "./facts";
import { T } from "./plan";

const TILE = { w: 84, h: 104, gap: 10 }, LEFT = 550, TOP = 760, ROW = 124;

/** The two codes under each other, checked one character at a time. */
export const Compare = () => {
  const t = useT(), C = T.code;
  if (t < C.lift || t >= C.leave + 14) return null;
  const out = ramp(t, C.leave, C.leave + 14, 0, 1, (x) => x), match = ramp(t, C.match, C.match + 22);
  const chars = [...CODE], dash = chars.indexOf("-");
  return (
    <div style={{ position: "absolute", inset: 0, opacity: 1 - out }}>
      {[{ name: "Browser", icon: "globe" }, { name: "VS Code", icon: "vscode" }].map((r, k) => (
        <div key={r.name}>
          <div style={{ position: "absolute", left: 330, top: TOP + k * ROW + 30, display: "flex", alignItems: "center", gap: 14, opacity: ramp(t, C.lift, C.lift + 18), color: color.ink, font: `600 32px/44px ${font.ui}` }}><Icon name={r.icon} size={32} color={color.soft} />{r.name}</div>
          {chars.map((ch, i) => {
            const p = ramp(t, C.lift + i * 2, C.lift + i * 2 + 30, 0, 1, travel);
            const seen = i === dash ? 0 : ramp(t, C.compare + (i > dash ? i - 1 : i) * C.step, C.compare + (i > dash ? i - 1 : i) * C.step + 9);
            return (
              <div key={i} style={{ position: "absolute", left: LEFT + i * (TILE.w + TILE.gap), top: TOP + k * ROW - (1 - p) * 150, width: TILE.w, height: TILE.h, opacity: p, borderRadius: 12, display: "grid", placeItems: "center", background: i === dash ? undefined : color.paper, color: seen > 0.5 ? color.green : color.ink, boxShadow: i === dash ? undefined : `inset 0 0 0 ${1.5 + 3 * seen}px ${seen > 0.02 ? color.green : color.lineStrong}`, font: `700 58px/1 ${font.mono}` }}>{ch}</div>
            );
          })}
        </div>
      ))}
      <div style={{ position: "absolute", left: LEFT + chars.length * (TILE.w + TILE.gap) + 34, top: TOP + 42, display: "flex", flexDirection: "column", alignItems: "center", gap: 8, opacity: match, transform: `scale(${0.8 + 0.2 * match})`, color: color.green, font: `650 34px/42px ${font.ui}` }}>
        <div style={{ width: 88, height: 88, borderRadius: 44, background: color.green, display: "grid", placeItems: "center" }}><Icon name="check" size={54} color="#fff" /></div>Match
      </div>
    </div>
  );
};
