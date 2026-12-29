import { font, ramp, settle, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { useTouch } from "../../ui/pointer";
import { COLUMNS, ME, PLACES, TASKS, type Task } from "./tasks";

/** Colours of the demo app, the same as in demo/task-board/src/style.css. */
const c = { ink: "#241F1B", quiet: "#6B6259", line: "#E4DDD2", page: "#F8F4EB", column: "#EDE6D9", accent: "#2E7D4F", edge: "#CFC6B8" } as const;
const TAG: Record<string, [string, string]> = {
  Planning: ["#6B4A0B", "#FBEBC3"], Content: ["#7F2F3C", "#F9E0DE"], Design: ["#54408A", "#EAE4F6"], Code: ["#1F5377", "#DDEBF3"], Research: ["#2F5D33", "#E1EEDB"],
};
const OWNER: Record<string, string> = { Maya: "#2E7D4F", Theo: "#B0562F", Ines: "#6554A8", Sam: "#5B6B78" };

/** Sizes in CSS px, on a page 1200 px wide. */
const LEFT = 72, TOP = 108, COL = 338.66, GAP = 20, PAD = 16, HEAD = 34, CARD = 131, STEP = CARD + 12;
export const BOARD = { w: 1200, h: 616, mineH: 330 } as const;
const height = (rows: number): number => PAD + HEAD + rows * STEP - 12 + PAD;

const Owner = ({ name, size = 14 }: { name: string; size?: number }) => (
  <div style={{ display: "flex", alignItems: "center", gap: 8, font: `450 ${size}px/26px ${font.ui}`, color: c.quiet }}>
    <span style={{ width: 26, height: 26, borderRadius: 13, display: "grid", placeItems: "center", background: OWNER[name], color: "#fff", font: `650 13px/1 ${font.ui}` }}>{name[0]}</span>{name}
  </div>
);

const Card = ({ task, lift = 0 }: { task: Task; lift?: number }) => (
  <div style={{
    boxSizing: "border-box", width: "100%", height: CARD, padding: 16, borderRadius: 12, background: "#fff", border: `1px solid ${c.line}`,
    boxShadow: `0 1px 2px rgb(80 56 36 / 0.07), 0 ${14 * lift}px ${28 * lift}px ${-8 * lift}px rgb(80 56 36 / ${0.34 * lift})`,
  }}>
    <span style={{ display: "inline-block", padding: "3px 9px", borderRadius: 6, font: `600 13px/18px ${font.ui}`, color: TAG[task.tag]![0], background: TAG[task.tag]![1] }}>{task.tag}</span>
    <div style={{ margin: "9px 0 14px", font: `600 17px/22px ${font.ui}`, letterSpacing: "-0.006em", color: c.ink }}>{task.title}</div>
    <Owner name={task.owner} />
  </div>
);

export interface BoardProps {
  /** The feature exists: the button "My tasks" stands beside the title. */
  feature?: boolean;
  /** The filter: on, off, or the film frame of the click that turns it on. */
  mine?: boolean | number;
  /** From this film frame the three cards answer once, one after the other. */
  joy?: number;
}

/**
 * The demo app's page, live. 1200 px wide, 616 high with nine tasks, 330 with three; it fills its parent with the page colour.
 * Anchors: `title`, `myTasks`, `count`, `me`, `board`, `card1` to `card9` in the order of the tasks, `mineRow` around Maya's three.
 */
export const Board = ({ feature = false, mine = false, joy }: BoardProps) => {
  const t = useT();
  const touch = useTouch("myTasks");
  const clicked = typeof mine === "number" ? mine : mine ? -1e6 : 1e9;
  const on = t >= clicked;
  const p = ramp(t, clicked + 8, clicked + 44, 0, 1, travel);
  const press = ramp(t, clicked, clicked + 7);
  const shown = on ? TASKS.filter((x) => x.owner === ME).length : TASKS.length;
  const high = height(3) + (height(1) - height(3)) * p;
  const colX = (k: number) => LEFT + k * (COL + GAP);
  return (
    <div style={{ position: "absolute", inset: 0, background: c.page, color: c.ink, overflow: "hidden" }}>
      <div style={{ position: "absolute", left: LEFT, right: LEFT, top: 36, width: BOARD.w - 2 * LEFT, height: 44, display: "flex", alignItems: "center", gap: 16 }}>
        <div data-a="title" style={{ font: `650 28px/40px ${font.ui}`, letterSpacing: "-0.024em" }}>Task board</div>
        {feature && (
          <div data-a="myTasks" style={{
            position: "relative", overflow: "hidden", boxSizing: "border-box", height: 43, padding: "0 18px", borderRadius: 22, display: "grid", placeItems: "center", font: `600 16px/22px ${font.ui}`,
            border: `1px solid ${on || touch.hover ? c.accent : c.edge}`, background: "#fff", color: press > 0.5 ? "#fff" : c.ink, transform: `scale(${touch.down ? 0.96 : 1})`,
          }}>
            <span style={{ position: "absolute", inset: -1, background: c.accent, opacity: press }} /><span style={{ position: "relative" }}>My tasks</span>
          </div>
        )}
        <div data-a="count" style={{ font: `450 16px/24px ${font.ui}`, color: c.quiet }}>{shown} tasks</div>
        <div data-a="me" style={{ marginLeft: "auto" }}><Owner name={ME} size={16} /></div>
      </div>
      <div data-a="board" style={{ position: "absolute", left: LEFT, top: TOP, width: BOARD.w - 2 * LEFT, height: high }} />
      <div data-a="mineRow" style={{ position: "absolute", left: LEFT + PAD, top: TOP + PAD + HEAD, width: BOARD.w - 2 * LEFT - 2 * PAD, height: CARD }} />
      {COLUMNS.map((name, k) => (
        <div key={name} style={{ position: "absolute", left: colX(k), top: TOP, width: COL, height: high, borderRadius: 16, background: c.column }}>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "14px 20px 0", font: `650 15px/22px ${font.ui}` }}>
            {name}<span style={{ color: c.quiet, fontWeight: 500 }}>{PLACES.filter((x) => x.column === k && (!on || x.mine)).length}</span>
          </div>
        </div>
      ))}
      {PLACES.map(({ task, column, row, mine: own, mineRow }, i) => {
        const out = own ? 0 : ramp(t, clicked + 2 + column * 3 + row * 2, clicked + 20 + column * 3 + row * 2, 0, 1, (x) => x * x);
        if (out >= 1) return null;
        const k = joy === undefined ? -1 : (t - joy - column * 8) / 46;
        const cheer = own && k > 0 && k < 1 ? Math.sin(Math.PI * settle(k)) : 0;
        const y = TOP + PAD + HEAD + (row + (own ? mineRow - row : 0) * p) * STEP - 11 * cheer;
        return (
          <div key={task.title} data-a={`card${i + 1}`} style={{
            position: "absolute", left: colX(column) + PAD, top: y, width: COL - 2 * PAD, zIndex: own ? 2 : 1, opacity: 1 - out, transform: `scale(${1 - 0.07 * out})`,
          }}><Card task={task} lift={Math.max(own && row !== mineRow ? Math.sin(Math.PI * p) : 0, cheer)} /></div>
        );
      })}
    </div>
  );
};
