import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { T } from "./plan";

const Address = ({ name, y, old, o }: { name: string; y: number; old?: number; o: number }) => (
  <div style={{ position: "absolute", left: 96, top: y, height: 108, display: "flex", alignItems: "center", gap: 26, padding: "0 40px 0 34px", borderRadius: 18, whiteSpace: "nowrap", opacity: o, background: old === undefined ? color.paper : "transparent", boxShadow: old === undefined ? `inset 0 0 0 3px ${color.clay}` : `inset 0 0 0 2px ${color.lineStrong}`, font: `550 46px/60px ${font.mono}`, letterSpacing: "-0.03em", color: old ? color.soft : color.ink }}>
    <Icon name={old === undefined ? "link" : "debug-disconnect"} size={40} color={old === undefined ? color.clay : color.soft} />
    <span style={{ position: "relative" }}><b style={{ fontWeight: 700 }}>{name}</b>.trycloudflare.com{old !== undefined && <span style={{ position: "absolute", left: 0, top: 30, height: 4, width: `${100 * old}%`, background: color.soft }} />}</span>
  </div>
);

/** A restart gives the temporary address a new name; the client follows in three steps. */
export const Renewed = () => {
  const t = useT(), P = T.temp;
  if (t < P.from) return null;
  const out = 1 - ramp(t, P.to - 14, P.to - 2), cut = ramp(t, P.restart, P.restart + 22, 0, 1, travel), fresh = ramp(t, P.fresh, P.fresh + 26);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: out }}>
      <Address name="calm-river-demo" y={360} old={cut} o={ramp(t, P.from + 14, P.from + 32) * (1 - 0.4 * cut)} />
      <div style={{ transform: `translateY(${(1 - fresh) * -40}px)` }}><Address name="quiet-meadow-demo" y={496} o={fresh} /></div>
      {["Remove the connector", "Add the new MCP URL", "Approve again"].map((s, i) => {
        const p = ramp(t, P.steps[i]!, P.steps[i]! + 22);
        return (
          <div key={s} style={{ position: "absolute", left: 96 + i * 584, top: 720 + (1 - p) * 18, width: 552, display: "flex", alignItems: "center", gap: 20, opacity: p, color: color.ink, font: `600 38px/48px ${font.ui}`, letterSpacing: "-0.012em" }}>
            <span style={{ width: 62, height: 62, flex: "none", borderRadius: 31, display: "grid", placeItems: "center", background: color.boneDeep }}>{i + 1}</span>{s}
          </div>
        );
      })}
    </div>
  );
};
