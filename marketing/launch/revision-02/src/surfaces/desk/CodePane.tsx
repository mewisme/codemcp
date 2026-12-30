/** The text editor of the desk's VS Code window: one open file, the caret or selection, and the change when it lands. */
import { T } from "../../lib/timeline.ts";
import { font, ramp, travel } from "../../lib/tokens.ts";
import { Line, PLAIN_MONO } from "./code.tsx";
import { CHARGE, KEY_ROW, LOOP_ROW, NEW_KEY, OLD_CALL, PLACE_ORDER } from "./project.ts";
import { ui } from "./theme.ts";

export const ROW = 38;
const SIZE = 26;
const CHAR = SIZE * 0.6;
const NUMBERS = 66;
const TEXT_X = 104;

/** The developer selects the suspicious call while the AI explains it. */
export const SELECT = { from: T.foundReply + 14, to: T.foundReply + 26 };
/** The struck line stays readable, then closes. */
const CLOSE = { from: T.callRetest - 4, to: T.callRetest + 6 };

interface Row {
  key: string;
  text: string;
  /** Line number; the line that is going away has none. */
  n?: number;
  open: number;
  change?: "added" | "removed";
}

function chargeRows(f: number): Row[] {
  const landed = f >= T.diffLand;
  const rows: Row[] = CHARGE.map((text, i) => ({ key: `l${i}`, text, n: landed && i === LOOP_ROW ? i + 2 : i + 1, open: 1 }));
  if (!landed) return rows;
  const old = rows[KEY_ROW] as Row;
  rows[KEY_ROW] = { ...old, n: undefined, open: 1 - ramp(f, CLOSE.from, CLOSE.to, 0, 1, travel), change: "removed" };
  rows.splice(LOOP_ROW, 0, { key: "new", text: NEW_KEY, n: LOOP_ROW + 1, open: ramp(f, T.diffLand, T.diffLand + 9, 0, 1, travel), change: "added" });
  return rows;
}

const caretOn = (f: number): boolean => f % 64 < 34;

function Caret({ row, col }: { row: number; col: number }) {
  return <div style={{ position: "absolute", left: TEXT_X + col * CHAR - 1, top: row * ROW + 3, width: 3, height: ROW - 6, background: ui.ink }} />;
}

function Guides({ text, row, active }: { text: string; row: number; active: boolean }) {
  const indent = text.length - text.trimStart().length;
  return (
    <>
      {[0, 2, 4, 6].filter((col) => col < indent).map((col) => {
        const lit = active && col === 2;
        return <div key={col} style={{ position: "absolute", left: TEXT_X + col * CHAR + (lit ? -1 : 0), top: row * ROW, width: lit ? 3 : 1, height: ROW, background: lit ? ui.clay : ui.line }} />;
      })}
    </>
  );
}

export function PlaceOrderFile({ f }: { f: number }) {
  return (
    <div style={{ position: "relative", fontFamily: font.mono, fontSize: SIZE, lineHeight: `${ROW}px`, ...PLAIN_MONO }}>
      <div style={{ position: "absolute", left: TEXT_X - 8, right: 0, top: 6 * ROW, height: ROW, boxShadow: `inset 0 0 0 1.5px ${ui.line}` }} />
      {PLACE_ORDER.map((text, i) => (
        <div key={i} style={{ position: "relative", height: ROW }}>
          <Guides text={text} row={0} active={false} />
          <span style={{ position: "absolute", width: NUMBERS, textAlign: "right", color: i === 6 ? ui.ink : ui.faint }}>{i + 1}</span>
          <span style={{ position: "absolute", left: TEXT_X }}><Line text={text} /></span>
        </div>
      ))}
      {caretOn(f) && <Caret row={6} col={(PLACE_ORDER[6] as string).length} />}
    </div>
  );
}

export function ChargeFile({ f }: { f: number }) {
  const rows = chargeRows(f);
  const landed = f >= T.diffLand;
  const picking = f >= SELECT.from && !landed;
  const from = (CHARGE[KEY_ROW] as string).indexOf(OLD_CALL);
  const picked = Math.round(ramp(f, SELECT.from, SELECT.to, 0, OLD_CALL.length, travel));
  const tint = 1 - ramp(f, CLOSE.from, CLOSE.to + 8, 0, 1, travel);
  const committed = f >= T.commitDone;
  return (
    <div style={{ position: "relative", fontFamily: font.mono, fontSize: SIZE, lineHeight: `${ROW}px`, ...PLAIN_MONO }}>
      {f < SELECT.from && <div style={{ position: "absolute", left: TEXT_X - 8, right: 0, top: 0, height: ROW, boxShadow: `inset 0 0 0 1.5px ${ui.line}` }} />}
      {rows.map((row, i) => {
        const added = row.change === "added";
        const removed = row.change === "removed";
        const caretLine = picking ? i === KEY_ROW : !landed && i === 0;
        return (
          <div key={row.key} style={{ position: "relative", height: ROW * row.open, overflow: "hidden" }}>
            {row.change && <div style={{ position: "absolute", inset: 0, left: NUMBERS + 14, background: added ? ui.greenTint : ui.redTint, opacity: added ? tint : 1 }} />}
            {((added && !committed) || removed) && <div style={{ position: "absolute", left: NUMBERS + 14, top: 0, width: 6, height: ROW, background: added ? ui.green : ui.red }} />}
            {row.change && <span style={{ position: "absolute", left: NUMBERS - CHAR, width: CHAR, color: added ? ui.green : ui.red, opacity: removed ? 1 : 0 }}>−</span>}
            <Guides text={row.text} row={0} active={picking && i >= KEY_ROW && i <= 19} />
            {picking && i === KEY_ROW && <div style={{ position: "absolute", left: TEXT_X + from * CHAR, top: 2, width: picked * CHAR, height: ROW - 4, borderRadius: 4, background: "rgb(198 97 63 / 0.24)" }} />}
            {row.n !== undefined && <span style={{ position: "absolute", width: NUMBERS, textAlign: "right", color: added && tint > 0.5 ? ui.green : caretLine ? ui.ink : ui.faint }}>{row.n}</span>}
            <span style={{ position: "absolute", left: TEXT_X, opacity: removed ? 0.72 : 1 }}><Line text={row.text} /></span>
          </div>
        );
      })}
      {f < SELECT.from && caretOn(f) && <Caret row={0} col={0} />}
    </div>
  );
}

/** While the change is shown, the tab is Git's inline diff, named as VS Code names it. */
export const inDiff = (f: number): boolean => f >= T.diffLand && f < CLOSE.from;

/** What the status bar says about the caret. */
export function caretLabel(f: number, charge: boolean): string {
  if (!charge) return `Ln 7, Col ${(PLACE_ORDER[6] as string).length + 1}`;
  if (f >= T.diffLand) return "Ln 12, Col 1";
  if (f < SELECT.from) return "Ln 1, Col 1";
  const picked = Math.round(ramp(f, SELECT.from, SELECT.to, 0, OLD_CALL.length, travel));
  return `Ln ${KEY_ROW + 1}, Col ${(CHARGE[KEY_ROW] as string).indexOf(OLD_CALL) + picked + 1}`;
}
