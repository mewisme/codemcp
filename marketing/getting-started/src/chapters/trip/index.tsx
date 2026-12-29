import { AbsoluteFill } from "remotion";
import { ramp, themes, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { ApprovalPage } from "../../surfaces/decision";
import recorded from "../../../demo/recorded/transcript.json";
import { ChapterTitle } from "../../ui/Chapter";
import { Screen } from "../../ui/Screen";
import { Say } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { beat } from "../../lib/timeline";
import { T } from "./plan";
import { Model, World, X } from "./World";

interface Eye { at: number; dur?: number; x: number; y: number; z: number }
/** The model point (x, y) stands in the middle of the picture, enlarged by z. */
const eye: Eye[] = [
  { at: 0, x: 620, y: 5, z: 1 },
  { at: T.leave + 6, dur: T.signin - T.leave, x: 2065, y: 5, z: 0.93 },
  { at: T.page - 14, dur: 46, x: 2960, y: 5, z: 0.93 },
  { at: T.away, dur: 44, x: 2065, y: 5, z: 0.93 },
  { at: T.far, dur: 48, x: (X.end + 60) / 2, y: 0, z: 0.605 },
  { at: T.costs, dur: 54, x: -10, y: 0, z: 1 },
];

const PAGE = { x: 700, y: 236, w: 1124, h: 790 };
const change = recorded.find((x) => x.client === "Claude" && x.tool === "edit_file" && x.args.path === "src/filter.js")!.args as { path: string; edits: { oldText: string; newText: string }[] };

export const Trip = () => {
  const t = useT();
  let v = eye[0]!;
  for (const m of eye.slice(1)) {
    if (t < m.at) break;
    const p = ramp(t, m.at, m.at + (m.dur ?? 46), 0, 1, travel);
    v = { at: 0, x: v.x + (m.x - v.x) * p, y: v.y + (m.y - v.y) * p, z: Math.exp(Math.log(v.z) + (Math.log(m.z) - Math.log(v.z)) * p) };
  }
  const enter = ramp(t, T.enter, T.enter + 50, 1000, 0) + ramp(t, T.leaveStage, T.leaveStage + 18, 0, 1000, (x) => x * x);
  return (
    <AbsoluteFill>
      {t >= T.enter && (
        <div style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: `translate(${960 - v.x * v.z}px, ${655 - v.y * v.z + enter}px) scale(${v.z})` }}>
          <Model /><World near={ramp(v.z, 0.7, 0.92, 0, 1, (q) => q)} />
        </div>
      )}
      <Window path={[{ at: 0, box: { ...PAGE, x: 1960 } }, { at: T.page, box: PAGE }, { at: T.away, box: { ...PAGE, x: 1960 } }]}>
        {(w, h) => <Screen name="trip-approval" w={w} h={h} size={[640, 450]} back={themes.light.bg} cursor={[{ at: T.allow - 30, to: "once", click: T.allow, gone: T.away + 10 }]}
          shots={[{ key: "approval", at: T.page - 20, ui: <ApprovalPage theme="light" request={{ tool: "edit_file", ...change }} openedAt={T.page} decidedAt={T.allow} /> }]} />}
      </Window>
      <ChapterTitle id="trip" />
      {(["trip.out", "trip.read", "trip.write", "trip.back", "trip.costs"] as const).map((id) => <Say key={id} id={id} x={96} y={92} w={1728} from={id === "trip.out" ? T.enter + 24 : undefined} to={id === "trip.costs" ? T.leaveStage + 12 : beat(id).to} />)}
    </AbsoluteFill>
  );
};
