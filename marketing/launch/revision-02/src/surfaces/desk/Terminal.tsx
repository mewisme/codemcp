/**
 * The bottom panel. CodeMCP runs `test_run` in a terminal of its own named "CodeMCP test: <command>"; the output is the captured
 * one without durations, zero counters and the stack trace.
 */
import type { ReactNode } from "react";
import { T } from "../../lib/timeline.ts";
import { font, ramp, travel } from "../../lib/tokens.ts";
import { PLAIN_MONO } from "./code.tsx";
import { Icon } from "./icons.tsx";
import { COMMAND, FAILED_AT, FAILURE, TESTS } from "./project.ts";
import { ui } from "./theme.ts";

const HEAD = 52;
const ROW = 36;
const KEY = 62;
const PAD = 14;

interface Output {
  at: number;
  h: number;
  body: ReactNode;
}

type Sign = "pass" | "fail" | "info";
const SIGN = { pass: ["check", ui.green], fail: ["close", ui.red], info: ["info", ui.faint] } as const;

function Test({ sign, children }: { sign: Sign; children: ReactNode }) {
  const [name, tone] = SIGN[sign];
  return (
    <span style={{ display: "flex", alignItems: "center", color: sign === "fail" ? ui.red : sign === "info" ? ui.soft : ui.ink, fontWeight: sign === "fail" ? 600 : 400 }}>
      <Icon name={name} size={sign === "info" ? 22 : 25} style={{ color: tone, width: 25, marginRight: 14 }} />
      {children}
    </span>
  );
}

/** The answer to the big failing line, at the same size. */
const Key = ({ children }: { children: ReactNode }) => (
  <span style={{ display: "flex", alignItems: "center", fontSize: 37, fontWeight: 700, letterSpacing: "-0.02em", color: ui.green }}>
    <Icon name="check" size={38} style={{ margin: "0 7px 0 -6px" }} />
    {children}
  </span>
);

const line = (at: number, body: ReactNode = null, h = ROW): Output => ({ at, h, body });
const command = (at: number) => line(at, <><span style={{ color: ui.faint }}>$ </span>{COMMAND}</>);

const FAILING: Output[] = [
  command(T.testRun),
  line(T.testRun + 34, <Test sign="pass">{TESTS[0]}</Test>),
  line(T.testFail, <Test sign="fail">{TESTS[1]}</Test>),
  line(T.testFail + 2, <Test sign="pass">{TESTS[2]}</Test>),
  line(T.testFail + 3, <Test sign="info">tests 3</Test>),
  line(T.testFail + 3, <Test sign="info">pass 2</Test>),
  line(T.testFail + 3, <Test sign="info">fail 1</Test>),
  line(T.testFail + 5, null, 34),
  line(T.testFail + 5, <Test sign="fail">failing tests:</Test>),
  line(T.testFail + 5, null, 14),
  line(T.testFail + 5, <span style={{ color: ui.soft }}>{FAILED_AT}</span>),
  line(T.testFail + 5, <Test sign="fail">{TESTS[1]}</Test>),
  line(T.testFail + 5, <span style={{ color: ui.soft, paddingLeft: 39 }}>AssertionError [ERR_ASSERTION]:</span>),
  line(T.testFail + 5, <span style={{ fontSize: 37, fontWeight: 700, color: ui.ink, paddingLeft: 39, letterSpacing: "-0.02em" }}>{FAILURE}</span>, KEY),
  line(T.testFail + 5, <span style={{ color: ui.soft, paddingLeft: 39 }}>2 !== 1</span>),
];

const PASSING: Output[] = [
  command(T.retestRun),
  line(T.retestFirst, <Test sign="pass">{TESTS[0]}</Test>),
  line(T.retestPass, <Key>{TESTS[1]}</Key>, KEY),
  line(T.retestPass + 6, <Test sign="pass">{TESTS[2]}</Test>),
  line(T.retestPass + 8, null, 16),
  line(T.retestPass + 8, <Test sign="info">tests 3</Test>),
  line(T.retestPass + 8, <Test sign="info">pass 3</Test>),
  line(T.retestPass + 8, <Test sign="info">fail 0</Test>),
];

export const PANEL_H = 436;
const VIEW = PANEL_H - HEAD - PAD;
/** The first run's panel is closed again while the film is at the stamp (1728-1890). */
const CLOSED = T.stamp1;

/** Open height of the panel, 0 to PANEL_H. */
export const panelHeight = (f: number): number =>
  f >= CLOSED && f < T.callRetest ? 0 : Math.round(PANEL_H * ramp(f, f < CLOSED ? T.testRun : T.callRetest, (f < CLOSED ? T.testRun : T.callRetest) + 8, 0, 1, travel));

const heightAt = (rows: Output[], f: number): number => rows.reduce((h, r) => (f >= r.at ? h + r.h : h), 0);

export function Terminal({ f }: { f: number }) {
  const rows = f < CLOSED ? FAILING : PASSING;
  const end = rows === FAILING ? T.testFail + 5 : T.retestPass + 8;
  const shown = rows.filter((r) => f >= r.at);
  // The burst after the failure scrolls in a few frames instead of one, so that the eye can follow it.
  const goal = Math.max(0, heightAt(rows, end) + 8 - VIEW);
  const scroll = f < end ? 0 : goal * ramp(f, end, end + 10, 0, 1, travel);
  return (
    <div style={{ height: PANEL_H, borderTop: `1.5px solid ${ui.lineStrong}`, background: ui.paper }}>
      <div style={{ height: HEAD, display: "flex", alignItems: "center", gap: 30, padding: "0 24px 0 30px", fontSize: 20, color: ui.soft }}>
        <span>Problems</span>
        <span>Output</span>
        <span style={{ height: HEAD, lineHeight: `${HEAD}px`, color: ui.ink, fontWeight: 500, boxShadow: `inset 0 -3px 0 ${ui.clay}` }}>Terminal</span>
        <span style={{ flex: 1 }} />
        <span style={{ display: "flex", alignItems: "center", gap: 10, color: ui.text }}>
          <Icon name="terminal" size={22} />
          CodeMCP test: node --test
        </span>
        <Icon name="add" size={23} />
        <Icon name="trash" size={22} />
        <Icon name="close" size={23} />
      </div>
      <div style={{ height: VIEW, marginTop: PAD, overflow: "hidden", padding: "0 30px", fontFamily: font.mono, fontSize: 25, color: ui.ink, ...PLAIN_MONO }}>
        <div style={{ transform: `translateY(${-scroll}px)` }}>
          {shown.map((r, i) => <div key={i} style={{ height: r.h, lineHeight: `${r.h}px` }}>{r.body}</div>)}
          {f < end && <div style={{ width: 14, height: 28, marginTop: 4, background: f % 64 < 34 ? ui.text : "transparent" }} />}
        </div>
      </div>
    </div>
  );
}
