/** Tool calls of the chat client: one card per run of calls, one compact row per call. */
import type { ReactNode } from "react";
import { T } from "../../lib/timeline.ts";
import { font, ramp, travel } from "../../lib/tokens.ts";
import { PLAIN_MONO } from "./code.tsx";
import { Icon } from "./icons.tsx";
import { COMMAND, COMMIT, HASH, MATCH_COUNT, MATCHES, SHOWN, TERM, USE_COUNT, USES, type Hit } from "./project.ts";
import { ui } from "./theme.ts";

type State = "running" | "waiting" | "done" | "good" | "failed";

/** A call's state and outcome from frame `at` on. */
interface Phase {
  at: number;
  state: State;
  text: string;
}

export interface Call {
  at: number;
  tool: string;
  arg?: string;
  phases: readonly Phase[];
  detail?: { from: number; to?: number; h: number; body: ReactNode };
}

const ROW = 104;
const DETAIL_LINE = 37;
const DETAIL_PAD = 18;
const OPENING = 10;

function Marked({ text }: { text: string }) {
  return (
    <>
      {text.split(TERM).map((part, i) => (
        <span key={i}>
          {i > 0 && <span style={{ background: ui.claySoft, color: ui.ink, borderRadius: 4, boxShadow: `0 0 0 2px ${ui.claySoft}` }}>{TERM}</span>}
          {part}
        </span>
      ))}
    </>
  );
}

const Path = ({ children }: { children: ReactNode }) => <span style={{ color: ui.ink, fontWeight: 600 }}>{children}</span>;

function Matches() {
  return (
    <>
      {SHOWN.map((m) => (
        <div key={m.path}>
          <div style={{ color: ui.soft }}>{m.path}:{m.line}</div>
          <div style={{ color: ui.ink }}><Marked text={m.text} /></div>
        </div>
      ))}
    </>
  );
}

function Uses({ hits }: { hits: readonly Hit[] }) {
  return (
    <>
      {hits.map((h) => (
        <div key={h.path} style={{ display: "flex", justifyContent: "space-between" }}>
          <Path>{h.path}</Path>
          <span>{h.lines.map((l) => l.line).join(", ")}</span>
        </div>
      ))}
    </>
  );
}

const lines = (n: number): number => n * DETAIL_LINE + DETAIL_PAD;
const [subject, rest] = [COMMIT.slice(0, COMMIT.indexOf(" idem")), COMMIT.slice(COMMIT.indexOf("idem"))];

export const LOOKING: readonly Call[] = [
  {
    at: T.callSearch,
    tool: "search_text",
    arg: TERM,
    phases: [
      { at: T.callSearch, state: "running", text: "Running" },
      { at: T.searchResults, state: "done", text: `${MATCH_COUNT} matches in ${MATCHES.length} files` },
    ],
    detail: { from: T.searchResults, to: T.callRead, h: lines(SHOWN.length * 2), body: <Matches /> },
  },
  {
    at: T.callRead,
    tool: "read_file",
    arg: "src/payments/charge.ts",
    phases: [
      { at: T.callRead, state: "running", text: "Running" },
      { at: T.fileOpen, state: "done", text: "22 lines" },
    ],
  },
  {
    at: T.callRefs,
    tool: "find_references",
    arg: "chargeOrder",
    phases: [
      { at: T.callRefs, state: "running", text: "Running" },
      { at: T.refsResults, state: "done", text: `${USE_COUNT} references in ${USES.length} files` },
    ],
    detail: { from: T.refsResults, to: T.callTest, h: lines(USES.length), body: <Uses hits={USES} /> },
  },
  {
    at: T.callTest,
    tool: "test_run",
    arg: COMMAND,
    phases: [
      { at: T.callTest, state: "running", text: "Allowed once" },
      { at: T.testFail + 8, state: "failed", text: "Allowed once · Failed" },
    ],
  },
];

export const FIXING: readonly Call[] = [
  {
    at: T.callEdit,
    tool: "edit_file",
    arg: "src/payments/charge.ts",
    phases: [
      { at: T.callEdit, state: "waiting", text: "Waiting for your approval" },
      { at: T.allow, state: "running", text: "Allowed once" },
      { at: T.diffLand, state: "done", text: "Allowed once · Edited and saved" },
    ],
  },
  {
    at: T.callRetest,
    tool: "test_run",
    arg: COMMAND,
    phases: [
      { at: T.callRetest, state: "running", text: "Allowed once" },
      { at: T.retestPass + 14, state: "good", text: "Allowed once · Passed" },
    ],
  },
  {
    at: T.commitPlan,
    tool: "git_commit_plan",
    phases: [
      { at: T.commitPlan, state: "running", text: "Running" },
      { at: T.commitPlan + 10, state: "done", text: "1 commit planned, nothing staged" },
    ],
    detail: { from: T.commitPlan + 10, h: lines(2), body: <><Path>{subject}</Path><br /><Path>{rest}</Path></> },
  },
  {
    at: T.commitAllowed,
    tool: "git_commit_apply",
    phases: [
      { at: T.commitAllowed, state: "running", text: "Allowed once" },
      { at: T.commitDone, state: "good", text: `Allowed once · Committed ${HASH}` },
    ],
  },
];

function detailHeight(c: Call, f: number): number {
  const d = c.detail;
  if (!d) return 0;
  const shut = d.to === undefined ? 0 : ramp(f, d.to, d.to + OPENING + 4, 0, 1, travel);
  return d.h * ramp(f, d.from, d.from + OPENING, 0, 1, travel) * (1 - shut);
}

/** Every call but the first grows in, so what stands below never jumps. */
function rowHeight(c: Call, f: number): number {
  return ROW + detailHeight(c, f);
}

export const cardHeight = (calls: readonly Call[]) => (f: number): number => calls.reduce((h, c) => (f >= c.at ? h + rowHeight(c, f) : h), 0);

const SIGN = {
  running: ["loading", ui.soft],
  waiting: ["clock", ui.amber],
  done: ["check", ui.soft],
  good: ["check", ui.green],
  failed: ["error", ui.red],
} as const;

const TONE: Record<State, string> = { running: ui.soft, waiting: ui.amber, done: ui.soft, good: ui.green, failed: ui.red };

export const Dot = () => <span style={{ color: ui.faint, margin: "0 9px" }}>·</span>;

function Outcome({ phase }: { phase: Phase }) {
  const [first, second] = phase.text.split(" · ");
  if (second === undefined) return <span style={{ color: TONE[phase.state], fontWeight: phase.state === "waiting" ? 600 : 400 }}>{first}</span>;
  return (
    <span>
      {first}
      <Dot />
      <span style={{ color: TONE[phase.state], fontWeight: phase.state === "done" ? 400 : 600 }}>{second}</span>
    </span>
  );
}

function Row({ c, f, first }: { c: Call; f: number; first: boolean }) {
  const phase = c.phases.reduce((p, n) => (f >= n.at ? n : p), c.phases[0] as Phase);
  const [icon, tone] = SIGN[phase.state];
  const open = detailHeight(c, f);
  return (
    <div style={{ height: rowHeight(c, f), overflow: "hidden", boxSizing: "border-box", borderTop: first ? undefined : `1.5px solid ${ui.line}`, padding: "19px 24px 0 66px", position: "relative" }}>
      <Icon name={icon} size={26} turn={phase.state === "running" ? (f * 7.5) % 360 : undefined} style={{ position: "absolute", left: 24, top: 22, color: tone }} />
      <div style={{ height: 34, lineHeight: "34px", fontFamily: font.mono, fontSize: 23, display: "flex", gap: 14, ...PLAIN_MONO }}>
        <span style={{ fontWeight: 650, color: ui.ink }}>{c.tool}</span>
        <span style={{ flex: 1, color: ui.soft, overflow: "hidden", textOverflow: "ellipsis" }}>{c.arg}</span>
      </div>
      <div style={{ height: 32, lineHeight: "32px", fontSize: 23, color: ui.soft }}><Outcome phase={phase} /></div>
      {open > 0 && c.detail && (
        <div style={{ margin: "8px 0 0 -42px", fontFamily: font.mono, fontSize: 25, letterSpacing: "-1px", lineHeight: `${DETAIL_LINE}px`, color: ui.soft, ...PLAIN_MONO }}>{c.detail.body}</div>
      )}
    </div>
  );
}

export function ToolCard({ calls, f }: { calls: readonly Call[]; f: number }) {
  return (
    <div style={{ borderRadius: 16, background: ui.chrome, boxShadow: `inset 0 0 0 1.5px ${ui.line}`, overflow: "hidden" }}>
      {calls.filter((c) => f >= c.at).map((c, i) => <Row key={c.tool} c={c} f={f} first={i === 0} />)}
    </div>
  );
}
