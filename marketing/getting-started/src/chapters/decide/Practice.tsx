import { beat } from "../../lib/timeline";
import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Pointer } from "../../ui/Screen";
import { Signal, way } from "../../ui/Signal";
import { Say } from "../../ui/Type";
import { paper } from "./kit";
import { K, P } from "./plan";

const LINK = way([[1360, 960], [1360, 784]]);

/** Two windows, drawn as plates: the project rests, the practice is active in a window of its own. */
export const Practice = () => {
  const t = useT();
  if (t < P.in || t > beat("dec.practice").to) return null;
  const gone = ramp(t, P.out, P.out + 22, 0, 1, (x) => x * x) * 900;
  const first = (1 - ramp(t, P.in, P.in + 40, 0, 1, travel)) * -900, second = (1 - ramp(t, P.second, P.second + 46, 0, 1, travel)) * 1200;
  const on = t >= P.click + 6, down = t >= P.click - 3 && t < P.click + 8;
  const hand = ramp(t, P.cursor - 32, P.cursor, 0, 1, travel), away = ramp(t, P.click + 26, P.click + 36), client = ramp(t, P.client, P.client + 24);
  return (
    <>
      <Say id="dec.practice" x={96} y={92} w={1700} />
      <div style={{ position: "absolute", inset: 0, transform: `translateY(${gone}px)` }}>
        <div style={{ transform: `translateX(${first}px)` }}>
          <Plate x={96} y={340} w={700} h={430} name="task-board" kind="Your project">
            <Line icon="lock" tone={color.ink}>Stays as it is</Line>
            <Line icon="debug-pause" tone={color.soft}>{on ? "Rests while the practice is active" : "Active in this window"}</Line>
          </Plate>
        </div>
        <div style={{ transform: `translateX(${second}px)` }}>
          <Plate x={896} y={340} w={928} h={430} name="task-board-practice" kind="Practice: a second VS Code window" dashed>
            {on
              ? <Line icon="pass-filled" tone={color.green}>Active in this window</Line>
              : <span style={{ width: 300, height: 76, marginTop: 4, borderRadius: 13, display: "grid", placeItems: "center", background: color.clayFill, color: "#fff", font: `600 31px/40px ${font.ui}`, transform: `scale(${down ? 0.96 : 1})`, outline: hand > 0.9 ? "4px solid rgb(169 70 38 / 0.25)" : undefined }}>Activate here</span>}
          </Plate>
        </div>
        {hand > 0 && away < 1 && <div style={{ position: "absolute", left: 1300 + (1 - hand) * 200, top: 606 + (1 - hand) * 220, opacity: Math.min(hand * 4, 1) - away }}><Pointer scale={down ? 0.87 : 1} /></div>}
        <Signal way={LINK} moves={[{ at: P.client + 10, dur: 26, to: 1 }]} />
        {client > 0 && (
          <div style={{ ...paper, position: "absolute", left: 1360, top: 930, transform: `translate(-50%, ${(1 - client) * 40}px)`, opacity: client, display: "flex", alignItems: "center", gap: 16, padding: "19px 30px 21px", font: `600 30px/38px ${font.ui}`, color: color.ink, whiteSpace: "nowrap" }}>
            <Icon name="plug" size={32} color={color.clay} />Practice client<span style={{ fontWeight: 450, color: color.soft }}>all five permissions</span>
          </div>
        )}
      </div>
    </>
  );
};

const Line = ({ icon, tone, children }: { icon: string; tone: string; children: string }) => (
  <div style={{ display: "flex", alignItems: "center", gap: 16, height: 62, font: `500 32px/42px ${font.ui}`, color: tone, whiteSpace: "nowrap" }}><Icon name={icon} size={34} color={tone} />{children}</div>
);
const Plate = ({ x, y, w, h, name, kind, dashed, children }: { x: number; y: number; w: number; h: number; name: string; kind: string; dashed?: boolean; children: React.ReactNode }) => (
  <div style={{ ...paper, position: "absolute", left: x, top: y, width: w, height: h, overflow: "hidden", ...(dashed ? { outline: `4px dashed ${color.clay}`, outlineOffset: 10 } : {}) }}>
    <div style={{ height: 54, background: "#F1EFE7", borderBottom: `1px solid ${color.line}`, display: "flex", alignItems: "center", gap: 10, padding: "0 22px" }}>{[0, 1, 2].map((i) => <span key={i} style={{ width: 13, height: 13, borderRadius: 7, background: color.lineStrong }} />)}</div>
    <div style={{ padding: "34px 44px" }}>
      <div style={{ font: `450 29px/38px ${font.ui}`, color: color.soft }}>{kind}</div>
      <div style={{ margin: "4px 0 30px", display: "flex", alignItems: "center", gap: 18, font: `600 54px/66px ${font.title}`, letterSpacing: "-0.025em", color: color.ink, whiteSpace: "nowrap" }}><Icon name="folder" size={48} color={color.clay} />{name}</div>
      {children}
    </div>
  </div>
);

/** Says through the whole practice whose window this is. */
export const PracticeTag = () => {
  const t = useT();
  const o = Math.min(ramp(t, P.client + 20, P.client + 40), 1 - ramp(t, K.out, K.out + 14));
  return o <= 0 ? null : (
    <div style={{ position: "absolute", right: 96, top: 36, opacity: o, display: "flex", alignItems: "center", gap: 10, padding: "6px 18px 8px", borderRadius: 12, border: `2.5px dashed ${color.clay}`, background: color.bone, font: `600 25px/32px ${font.ui}`, color: color.clayFill }}>Practice<span style={{ fontWeight: 500, color: color.soft }}>task-board-practice</span></div>
  );
};
