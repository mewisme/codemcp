import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Pointer } from "../../ui/Screen";

/** The hand is at a place from `at` to `leave`; `bow` is how far the way onwards swings. */
export interface Stop { at: number; leave: number; x: number; y: number; press?: boolean; bow?: number }
export interface Load { from: number; to: number; kind: "code" | "error" }

function spot(stops: Stop[], t: number): [number, number] {
  const i = Math.max(0, stops.findLastIndex((s) => s.at <= t));
  const a = stops[i]!, b = stops[i + 1];
  if (!b || t <= a.leave) return [a.x, a.y];
  const k = ramp(t, a.leave, b.at, 0, 1, travel), lift = Math.sin(Math.PI * k) * (a.bow ?? 0);
  return [a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k + lift];
}

/** The errand between two windows: one hand, what it carries, and the two arcs it wears into the desk. */
export const Errand = ({ stops, loads, gone }: { stops: Stop[]; loads: Load[]; gone: number }) => {
  const t = useT();
  const start = stops[0]!.at;
  if (t < start || t >= gone + 14) return null;
  const [x, y] = spot(stops, t);
  const load = loads.find((l) => t >= l.from && t < l.to + 8);
  const k = load ? Math.min(ramp(t, load.from, load.from + 10), 1 - ramp(t, load.to, load.to + 8)) : 0;
  const press = stops.some((s) => s.press && t >= s.at && t < s.at + 9) ? 1 : 0;
  const track = (a: number, b: number) => { const p: string[] = []; for (let f = a; f <= b; f += 0.5) p.push(spot(stops, f).map((v) => v.toFixed(1)).join(" ")); return p.length > 1 ? `M${p.join("L")}` : ""; };
  const before = spot(stops, t - 5), tilt = Math.max(-14, Math.min(14, (x - before[0]) * 0.12));
  return (
    <div style={{ position: "absolute", inset: 0, opacity: 1 - ramp(t, gone, gone + 14) }}>
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }} fill="none" stroke="#8C7B64" strokeLinejoin="round" strokeLinecap="round">
        {stops.map((s, i) => s.bow && t > s.leave && stops[i + 1] && <path key={s.at} d={track(s.leave, Math.min(t, stops[i + 1]!.at))} strokeWidth={9} opacity={0.22} />)}
      </svg>
      <div style={{ position: "absolute", left: x, top: y }}>
        {load && (
          <div style={{ position: "absolute", left: 20, top: 24, width: 176, height: 104, borderRadius: 14, boxSizing: "border-box", padding: "16px 18px", opacity: k, transform: `rotate(${tilt}deg) scale(${0.5 + 0.5 * k})`, transformOrigin: "0 0", background: load.kind === "code" ? "#262421" : color.paper, boxShadow: `inset 0 0 0 3px ${load.kind === "code" ? "#57534B" : color.red}, 0 26px 40px -16px rgb(80 56 36 / 0.7)` }}>
            {load.kind === "error"
              ? <div style={{ display: "flex", alignItems: "center", gap: 10, height: "100%", font: `650 30px/36px ${font.ui}`, color: color.red }}><Icon name="error" size={36} color={color.red} />Error</div>
              : <div style={{ display: "grid", gap: 12, paddingTop: 4 }}>{[["#6FAEDB", 0.7], ["#ECEBE6", 1], ["#CE9178", 0.55]].map(([tone, w]) => <div key={tone} style={{ height: 9, borderRadius: 5, background: tone as string, width: `${(w as number) * 100}%` }} />)}</div>}
          </div>
        )}
        <Pointer scale={1.2 - 0.16 * press} />
      </div>
    </div>
  );
};
