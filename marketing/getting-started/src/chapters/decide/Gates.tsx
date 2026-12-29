import { beat } from "../../lib/timeline";
import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Signal, way } from "../../ui/Signal";
import { Callout, Say } from "../../ui/Type";
import { paper, PERMISSIONS, Verdicts } from "./kit";
import { G } from "./plan";

const Y = 760, FROM = 372, TO = 1536;
const path = way([[FROM, Y], [TO, Y]]);
const LEFT = [428, 786, 1144] as const, WIDE = 324, TOP = 296, HIGH = 640;
/** Where the pulse stops in a gate, and where the barrier stands. */
const stop = (gate: number) => (LEFT[gate]! + 116 - FROM) / (TO - FROM);
const SLOT = { top: 390, h: 148 };

/** Three gates across one path. A write gets through all of them; a download is turned away at the first. */
export const Gates = () => {
  const t = useT();
  if (t < G.in || t > beat("dec.gates").to) return null;
  const up = (k: number) => (1 - ramp(t, G.in + k * 5, G.in + k * 5 + 42, 0, 1, travel)) * 860 + ramp(t, G.out, G.out + 18, 0, 1, (x) => x * x) * 900;
  const second = t >= G.swap;
  const lift = [ramp(t, G.toMode - 12, G.toMode + 6) - ramp(t, G.swap - 10, G.swap + 8), ramp(t, G.toYou - 12, G.toYou + 6) - ramp(t, G.swap - 10, G.swap + 8), ramp(t, G.click + 4, G.click + 20) - ramp(t, G.swap - 10, G.swap + 8)];
  const refused = ramp(t, G.refused, G.refused + 10), done = ramp(t, G.done, G.done + 14) - ramp(t, G.swap, G.swap + 14);
  const pressed = t >= G.click && t < G.click + 9;
  const swap = ramp(t, G.swap, G.swap + 16);
  return (
    <>
      <Say id="dec.gates" x={96} y={92} w={1700} from={G.say} />
      <Plate x={96} dy={up(0)} w={FROM - 96} icon={second ? "globe" : "edit"} name={second ? "Network" : "Write"} sub={second ? "download a file" : "src/filter.js"} tone={refused > 0.5 ? color.red : color.clay} o={second ? swap : 1} />
      {[
        { name: "The grant", sub: "OAuth or token", icon: "key" }, { name: "Permission mode", sub: "one per workspace", icon: "settings" }, { name: "You", sub: "when the mode asks", icon: "account" },
      ].map((g, k) => (
        <div key={g.name} style={{ position: "absolute", left: LEFT[k], top: TOP, width: WIDE, height: HIGH, transform: `translateY(${up(k + 1)}px)` }}>
          <div style={{ ...paper, position: "absolute", inset: 0 }} />
          <div style={{ position: "absolute", left: 28, top: 28, display: "flex", alignItems: "center", gap: 11, font: `600 27px/40px ${font.title}`, letterSpacing: "-0.018em", color: color.ink, whiteSpace: "nowrap" }}><Icon name={g.icon} size={28} color={color.clay} />{g.name}</div>
          <div style={{ position: "absolute", left: 28, top: 74, font: `450 25px/34px ${font.ui}`, color: color.soft }}>{g.sub}</div>
          <div style={{ position: "absolute", left: 28, right: 20, top: 132 }}>
            {k === 0 && PERMISSIONS.map((p, i) => {
              const yes = i < 3, hit = (i === 1 && t >= G.granted && !second) || (i === 3 && t >= G.refused);
              return (
                <div key={p.name} style={{ display: "flex", alignItems: "center", gap: 12, height: 43, padding: "0 10px", margin: "0 -10px", borderRadius: 9, background: hit ? (yes ? "rgb(46 125 79 / 0.13)" : "rgb(179 55 43 / 0.12)") : "transparent", font: `${hit ? 600 : 500} 26px/34px ${font.ui}`, color: yes ? color.ink : "#8B8177" }}>
                  <Icon name={yes ? "check" : "close"} size={24} color={yes ? color.green : color.red} />{p.name}
                </div>
              );
            })}
            {k === 1 && (
              <div style={{ marginTop: 18, padding: "20px 20px 22px", borderRadius: 12, background: "rgb(198 97 63 / 0.1)" }}>
                <div style={{ font: `600 27px/34px ${font.ui}`, color: color.clayFill, whiteSpace: "nowrap" }}>Ask for Approval</div>
                <div style={{ marginTop: 10, font: `450 24px/32px ${font.ui}`, color: color.ink }}>Reads run.<br />Changes wait for you.</div>
              </div>
            )}
            {k === 2 && (
              <div style={{ marginTop: 18, display: "grid", gap: 14 }}>
                <span style={{ height: 62, borderRadius: 11, display: "grid", placeItems: "center", boxShadow: `inset 0 0 0 2px ${color.lineStrong}`, font: `600 27px/34px ${font.ui}`, color: color.red }}>Deny</span>
                <span style={{ height: 62, borderRadius: 11, display: "grid", placeItems: "center", background: color.clayFill, font: `600 27px/34px ${font.ui}`, color: "#fff", transform: `scale(${pressed ? 0.95 : 1})`, boxShadow: t >= G.click && !second ? `0 0 0 4px ${color.paper}, 0 0 0 7px ${color.green}` : undefined }}>Allow once</span>
              </div>
            )}
          </div>
          <div style={{ position: "absolute", left: 0, right: 0, top: SLOT.top, height: SLOT.h, background: "#E2D9C9", boxShadow: "inset 0 9px 12px -8px rgb(80 56 36 / 0.45), inset 0 -2px 0 rgb(255 255 255 / 0.6)" }} />
        </div>
      ))}
      <Callout x={LEFT[0]} y={TOP + HIGH + 24} from={G.granted} to={G.out} tone={color.soft}>An example client with Read, Write and Execute.</Callout>
      <Plate x={TO} dy={up(4)} w={1824 - TO} icon="folder" name="Your project" sub={done > 0.5 ? "changed" : "task-board"} tone={done > 0.5 ? color.green : color.ink} />
      <div style={{ position: "absolute", inset: 0, transform: `translateY(${up(2)}px)` }}>
        <Signal way={path} line={{ at: G.in + 30, dur: 40 }} />
        <Signal way={path} gone={G.swap - 8} moves={[
          { at: G.ask, dur: 32, to: stop(0) }, { at: G.toMode, dur: 34, to: stop(1) }, { at: G.toYou, dur: 34, to: stop(2), mark: "wait" }, { at: G.go, dur: 34, to: 1, tone: "green" },
        ]} />
        <Signal way={path} moves={[{ at: G.ask2, dur: 32, to: stop(0) }, { at: G.refused, dur: 1, to: stop(0) - 0.0001, tone: "red", mark: "refused" }, { at: G.back, dur: 36, to: 0.02, tone: "red" }]} />
      </div>
      {LEFT.map((x, k) => {
        const h = SLOT.h * (1 - 0.88 * lift[k]!);
        // The barrier and the verdict belong to their card and come and go with it.
        return (
          <div key={x} style={{ position: "absolute", inset: 0, transform: `translateY(${up(k + 1)}px)` }}>
            <div style={{ position: "absolute", left: x + 214, top: TOP + SLOT.top, width: 18, height: h, borderRadius: "0 0 5px 5px", background: k === 0 && refused > 0.5 ? color.red : lift[k]! > 0.5 ? color.green : color.ink }} />
            {k === 0 && <Verdicts x={x} y={TOP + 566} w={WIDE} at={G.granted} until={G.swap} v="runs">Write is granted</Verdicts>}
            {k === 0 && <Verdicts x={x} y={TOP + 566} w={WIDE} at={G.refused} v="no">Not granted</Verdicts>}
            {k === 1 && <Verdicts x={x} y={TOP + 566} w={WIDE} at={G.asks} until={G.swap} v="asks">This one asks</Verdicts>}
            {k === 2 && <Verdicts x={x} y={TOP + 566} w={WIDE} at={G.click + 6} until={G.swap} v="runs">You allow it</Verdicts>}
          </div>
        );
      })}
    </>
  );
};

const Plate = ({ x, w, dy, icon, name, sub, tone, o = 1 }: { x: number; w: number; dy: number; icon: string; name: string; sub: string; tone: string; o?: number }) => (
  <div style={{ ...paper, position: "absolute", left: x, top: Y - 92, width: w, height: 184, transform: `translateY(${dy}px)` }}>
    <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 8, borderRadius: "18px 0 0 18px", background: tone }} />
    <div style={{ padding: "26px 10px 0 32px", opacity: o, whiteSpace: "nowrap" }}>
      <Icon name={icon} size={36} color={tone} />
      <div style={{ marginTop: 6, font: `600 31px/40px ${font.title}`, letterSpacing: "-0.015em", color: color.ink }}>{name}</div>
      <div style={{ font: `450 25px/32px ${font.ui}`, color: color.soft }}>{sub}</div>
    </div>
  </div>
);
