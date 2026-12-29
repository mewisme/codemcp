import type { ReactNode } from "react";
import { color, font, ramp, themes, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { pulseAt, Signal, way, type Move, type Way } from "../../ui/Signal";
import { T } from "./plan";

/** Places along the way, in the pixels of the model. The way runs at y 0. */
export const X = { model: -640, chat: 0, chatEdge: 560, vscode: 1130, codemcp: 1210, signin: 1390, hub: 1500, grants: 1700, you: 2090, project: 2330, end: 2890 } as const;
const LANE = { read: -156, write: -78, run: 0, network: 78, control: 156 } as const;
const YOU = 30;

const road = way([[X.chatEdge, -90], [820, -90], [1010, 0], [X.hub, 0]], 90);
const readRoad = way([[X.hub, 0], [1570, 0], [1630, LANE.read], [X.project, LANE.read]], 44);
const writeRoad = way([[X.hub, 0], [1560, 0], [1630, LANE.write], [1880, LANE.write], [1960, YOU], [X.project, YOU]], 44);
const runRoad = way([[X.hub, 0], [1880, 0], [1960, YOU], [X.project, YOU]], 30);
const youAt = 1 - (X.project - X.you) / writeRoad.length;

const roadMoves: Move[] = [
  { at: T.leave, dur: T.signin - T.leave, to: 1 - (X.hub - X.signin + 60) / road.length }, { at: T.known + 6, dur: T.hub - T.known - 6, to: 1 },
  { at: T.back + 50, dur: T.home - T.back - 50, to: 0, tone: "green" },
];
const readMoves: Move[] = [{ at: T.read, dur: T.readIn - T.read, to: 1 }, { at: T.readBack, dur: T.readHome - T.readBack, to: 0, tone: "green" }];
const writeMoves: Move[] = [
  { at: T.write, dur: T.stop - T.write, to: youAt, mark: "wait" }, { at: T.on, dur: T.changed - T.on, to: 1 }, { at: T.back, dur: 56, to: 0, tone: "green" },
];

/** What travels, written on a slip that hangs over the pulse. */
const Slip = ({ way: w, moves, from, to, size = 28, children }: { way: Way; moves: Move[]; from: number; to: number; size?: number; children: string }) => {
  const t = useT();
  const o = Math.min(ramp(t, from, from + 10), 1 - ramp(t, to, to + 9));
  if (o <= 0) return null;
  const [x, y] = w.at(pulseAt(moves, t));
  return <div style={{ position: "absolute", left: x, top: y - 30, transform: `translate(-50%, -100%) scale(${0.8 + 0.2 * o})`, transformOrigin: "50% 100%", opacity: o, padding: "8px 18px 10px", borderRadius: 10, background: color.ink, color: "#fff", font: `600 ${size}px/1.2 ${font.ui}`, whiteSpace: "nowrap" }}>{children}</div>;
};

const Signals = () => (
  <>
    <Signal way={road} line={{ at: T.enter - 1, dur: 1 }} moves={roadMoves} width={8} />
    <Signal way={runRoad} line={{ at: T.enter - 1, dur: 1 }} width={8} />
    <Signal way={writeRoad} line={{ at: T.enter - 1, dur: 1 }} moves={writeMoves} width={8} />
    <Signal way={readRoad} line={{ at: T.enter - 1, dur: 1 }} width={8} />
    <Signal way={readRoad} moves={readMoves} width={8} gone={T.write - 10} />
  </>
);

/** A gate stands across the way: the line goes in at its face and comes out behind it. */
const Gate = ({ x, high, slots, tone }: { x: number; high: number; slots: { y: number; open: boolean; lit?: number }[]; tone?: string }) => {
  const d = 40, rise = 24, h = high / 2;
  const face = (o: number) => `${x - d + o},${-h + rise} ${x + d + o},${-h - rise} ${x + d + o},${h - rise} ${x - d + o},${h + rise}`;
  return (
    <svg width={1} height={1} style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }}>
      <polygon points={face(16)} fill="#B9AE9C" stroke="#B9AE9C" strokeWidth={10} strokeLinejoin="round" />
      <polygon points={face(0)} fill={color.paper} stroke={tone ?? color.lineStrong} strokeWidth={tone ? 7 : 4} strokeLinejoin="round" />
      {slots.map((s) => (
        <g key={s.y} transform={`translate(${x} ${s.y}) skewY(-31)`}>
          <ellipse rx={13} ry={23} fill={s.open ? color.ink : color.boneDeep} stroke={s.open ? "none" : color.lineStrong} strokeWidth={4} />
          {!!s.lit && <ellipse rx={19} ry={30} fill="none" stroke={color.green} strokeWidth={6} opacity={s.lit} />}
        </g>
      ))}
    </svg>
  );
};

const Name = ({ x, y, title, ask, near }: { x: number; y: number; title: string; ask: string; near: number }) => (
  <div style={{ position: "absolute", left: x - 200, top: y, width: 400, textAlign: "center" }}>
    <div style={{ font: `600 40px/46px ${font.title}`, letterSpacing: "-0.02em", color: color.ink }}>{title}</div>
    <div style={{ font: `450 28px/36px ${font.ui}`, color: color.soft, opacity: near }}>{ask}</div>
  </div>
);

const ChatCard = () => {
  const t = useT();
  const waiting = t >= T.leave + 20 && t < T.home;
  const line = (from: number): { opacity: number; transform: string } => { const p = ramp(t, from, from + 22); return { opacity: p, transform: `translateY(${(1 - p) * 22}px)` }; };
  return (
    <div style={{ position: "absolute", left: X.chat, top: -300, width: X.chatEdge, height: 600, boxSizing: "border-box", borderRadius: 26, background: color.paper, boxShadow: "0 0 0 2px rgb(36 31 27 / 0.12), 0 40px 80px -36px rgb(80 56 36 / 0.5)", color: color.ink }}>
      <div style={{ height: 88, display: "flex", alignItems: "center", gap: 16, padding: "0 30px", borderBottom: `2px solid ${color.line}`, font: `600 40px/46px ${font.title}`, letterSpacing: "-0.02em" }}><Icon name="comment-discussion" size={38} color={color.soft} />AI chat</div>
      <div style={{ padding: "34px 30px", display: "grid", gap: 34, font: `450 37px/46px ${font.ui}` }}>
        <div style={{ justifySelf: "end", maxWidth: 440, padding: "16px 26px 19px", borderRadius: "26px 26px 8px 26px", background: "#F1EBDF", ...line(T.ask) }}>Add a “My tasks” filter.</div>
        {waiting && <div style={{ display: "flex", gap: 12, height: 43, alignItems: "center", opacity: ramp(t, T.leave + 20, T.leave + 40) }}>{[0, 1, 2].map((i) => <span key={i} style={{ width: 14, height: 14, borderRadius: 7, background: color.soft, opacity: 0.3 + 0.5 * Math.max(0, Math.sin((t - i * 12) / 12)) }} />)}</div>}
        {t >= T.home && <div style={{ display: "flex", alignItems: "center", gap: 14, fontWeight: 600, ...line(T.home) }}><Icon name="pass-filled" size={36} color={color.green} />Done.</div>}
      </div>
    </div>
  );
};

const FILES = ["README.md", "src/board.js", "src/filter.js", "src/tasks.js", "test/board.test.js"];
const Project = ({ far }: { far: boolean }) => {
  const t = useT();
  const theme = themes.light;
  const read = Math.min(ramp(t, T.readIn, T.readIn + 14), 1 - ramp(t, T.write, T.write + 20)), edit = ramp(t, T.changed, T.changed + 14);
  const seen = ramp(t, T.place, T.place + 16);
  return (
    <div style={{ position: "absolute", left: X.project, top: -300, width: X.end - X.project, height: 600, boxSizing: "border-box", borderRadius: 26, overflow: "hidden", background: theme.bg, boxShadow: `0 0 0 ${2 + 2 * seen}px ${seen > 0.5 ? color.ink : "rgb(36 31 27 / 0.12)"}, 0 40px 80px -36px rgb(80 56 36 / 0.5)`, color: theme.text }}>
      <div style={{ height: 88, display: "flex", alignItems: "center", gap: 16, padding: "0 30px", background: theme.chrome, borderBottom: `2px solid ${color.line}`, font: `600 40px/46px ${font.title}`, letterSpacing: "-0.02em" }}><Icon name="folder-active" size={38} color={color.soft} />task-board<span style={{ marginLeft: "auto", font: `600 37px/46px ${font.ui}`, letterSpacing: 0, opacity: seen }}>Active</span></div>
      <div data-small={far ? "" : undefined} style={{ padding: "22px 18px", display: "grid", gap: 6 }}>
        {FILES.map((f) => {
          const mine = f === "src/filter.js", on = mine ? Math.max(read, edit) : 0, tone = edit > 0 ? color.green : color.clay;
          return (
            <div key={f} style={{ position: "relative", height: 74, display: "flex", alignItems: "center", gap: 16, padding: "0 18px", font: `500 30px/40px ${font.mono}`, letterSpacing: "-0.03em" }}>
              <div style={{ position: "absolute", inset: 0, borderRadius: 14, background: tone, opacity: 0.13 * on }} />
              <Icon name="file" size={30} color={on > 0.5 ? tone : theme.text3} />{f}
              {on > 0 && <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 9, font: `600 28px/36px ${font.ui}`, letterSpacing: 0, color: tone, opacity: on }}><Icon name={edit > 0 ? "check" : "eye"} size={29} color={tone} />{edit > 0 ? "Changed" : "Read"}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
};

const slotName = (name: string, y: number, open: boolean, far: boolean): ReactNode => (
  <div key={name} data-small={far ? "" : undefined} style={{ position: "absolute", left: X.grants + 66, top: open ? y - 42 : y - 18, display: "flex", alignItems: "center", gap: 8, font: `600 27px/36px ${font.ui}`, color: open ? color.ink : color.soft }}>
    {!open && <Icon name="lock" size={25} color={color.soft} />}{name}
  </div>
);

/** The way of a request as one long model: the chat, the connection, two gates, a person, the project. */
export const World = ({ near }: { near: number }) => {
  const t = useT();
  /** Seen as a whole the model shows places, not small print. */
  const far = near < 1;
  const known = ramp(t, T.known, T.known + 14);
  const readLit = Math.min(ramp(t, T.read + 34, T.read + 44), 1 - ramp(t, T.write - 20, T.write)), writeLit = ramp(t, T.write + 30, T.write + 40);
  return (
    <>
      <div style={{ position: "absolute", left: X.vscode, top: -420, width: X.end + 60 - X.vscode, height: 850, borderRadius: 46, background: "#E6DECF" }}>
        <div style={{ position: "absolute", left: 40, bottom: 24, display: "flex", alignItems: "center", gap: 14, font: `600 40px/46px ${font.title}`, letterSpacing: "-0.02em", color: color.soft }}><Icon name="vscode" size={38} color={color.soft} />VS Code</div>
      </div>
      <div style={{ position: "absolute", left: X.codemcp, top: -350, width: 730, height: 690, borderRadius: 34, background: color.bone, boxShadow: `inset 0 0 0 3px ${color.lineStrong}` }}>
        <div style={{ position: "absolute", left: 34, top: 20, font: `600 40px/46px ${font.title}`, letterSpacing: "-0.02em", color: color.clay }}>CodeMCP</div>
      </div>
      <Signals />
      <Gate x={X.signin} high={330} slots={[{ y: 0, open: true, lit: known }]} />
      <Gate x={X.grants} high={440} slots={[{ y: LANE.read, open: true, lit: readLit }, { y: LANE.write, open: true, lit: writeLit }, { y: LANE.run, open: true }, { y: LANE.network, open: false }, { y: LANE.control, open: false }]} />
      <div style={{ position: "absolute", left: 0, top: 0, width: 3000, height: 1, clipPath: `polygon(${[[X.signin - 90, -500], [X.signin, -500], [X.signin, 500], [X.grants - 90, 500], [X.grants - 90, -500], [X.grants, -500], [X.grants, 500], [X.signin - 90, 500]].map(([x, y]) => `${x}px ${y}px`).join(", ")})` }}><Signals /></div>
      <div style={{ opacity: 1 - ramp(t, T.costs, T.costs + 14) }}><Name x={850} y={36} title="Connection" ask="The route you pick" near={near} /></div>
      <Name x={X.signin} y={222} title="Sign-in" ask="Who is calling?" near={near} />
      <Name x={X.grants + 30} y={242} title="Permissions" ask="What did you grant?" near={near} />
      {(["Read", "Write", "Execute", "Network", "Control"] as const).map((n, i) => slotName(n, -156 + 78 * i, i < 3, far))}
      <div style={{ position: "absolute", left: X.you - 48, top: YOU - 48, width: 96, height: 96, borderRadius: 48, background: color.paper, boxShadow: `inset 0 0 0 5px ${color.clay}`, display: "grid", placeItems: "center" }}><Icon name="account" size={54} color={color.clay} /></div>
      <Name x={X.you + 10} y={YOU + 62} title="You" ask="May it change this?" near={near} />
      <Slip way={road} moves={roadMoves} from={T.leave} to={T.known + 6}>Add a filter</Slip>
      <Slip way={readRoad} moves={readMoves} from={T.read + 8} to={T.read + 32}>Read filter.js</Slip>
      <Slip way={writeRoad} moves={writeMoves} from={T.stop - 8} to={T.on + 14}>Change filter.js</Slip>
      <Slip way={road} moves={roadMoves} from={T.back + 52} to={T.home - 20} size={42}>Done</Slip>
      <ChatCard />
      <Project far={far} />
    </>
  );
};

/** The model itself is no part of CodeMCP: it stands on the far side of the chat, at the provider. */
export const Model = () => {
  const t = useT();
  const p = ramp(t, T.costs + 4, T.costs + 44, 0, 1, travel);
  if (p <= 0) return null;
  return (
    <>
      <div style={{ position: "absolute", left: X.model, top: -360, width: X.chatEdge + 60 - X.model, height: 720, borderRadius: 46, background: "#E6DECF", opacity: p }} />
      <div style={{ position: "absolute", left: X.model + 40, bottom: -344, font: `600 40px/46px ${font.title}`, letterSpacing: "-0.02em", color: color.soft, opacity: p }}>Your chat provider</div>
      <div style={{ position: "absolute", left: X.model + 440, top: -4, width: 200 * p, height: 8, background: color.clay }} />
      <div style={{ position: "absolute", left: X.model + 90, top: -150, width: 350, height: 300, borderRadius: 40, background: color.ink, color: "#fff", display: "grid", placeItems: "center", alignContent: "center", gap: 18, font: `600 46px/54px ${font.title}`, letterSpacing: "-0.02em", opacity: p, transform: `translateX(${(1 - p) * 60}px)` }}><Icon name="sparkle" size={76} color="#D97757" />AI model</div>
    </>
  );
};
