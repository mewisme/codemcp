import type { ReactNode } from "react";
import { color, font, ramp, span, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { beat } from "../../lib/timeline";
import { Screen } from "../../ui/Screen";
import { Say } from "../../ui/Type";
import { Window, type Box } from "../../ui/Window";
import { Clients, ControlCenter, RevokeClientDialog } from "../../surfaces/codemcp/index";
import { Browser, ClaudeConnectors, SignInWaiting } from "../../surfaces/clients/index";
import { ApprovalPage, ConsentPage, type ApprovalRequest, type ScopeName } from "../../surfaces/decision/index";
import { CodeEditor, CodeMcpSidebar, dialogP, ModalDialog, Terminal, VSCode, type EditorTab } from "../../surfaces/vscode/index";
import { Meaning } from "./Meaning";
import { T } from "./plan";
import { boardAfter, boardBefore, boardEdit, command, filterAfter, filterBefore, filterEdit, output, signIn, testFile } from "./recorded";

const FOLDER = "task-board", LIGHT = "light", DARK = "dark", ADDRESS = "https://calm-river-demo.trycloudflare.com/mcp";
const RELEASE = 5;
const even = (x: number) => x;
/** Pages and files scroll: a line at the edge of the window is cut on purpose. */
const Cut = ({ children }: { children: ReactNode }) => <div data-crop="scroll" style={{ position: "absolute", inset: 0 }}>{children}</div>;
/** Ends an editor `cut` px earlier, after a whole line. */
const Whole = ({ cut, children }: { cut: number; children: ReactNode }) => <div style={{ position: "absolute", inset: `0 0 ${cut}px` }}>{children}</div>;

// ---- Back in the project, and the new grant ------------------------------------------------------------------------------------------

const LOW: Box = { x: 96, y: 270, w: 1728, h: 770 };
const S = 1000;

const Project = () => {
  const t = useT();
  const active = t >= T.active + RELEASE;
  if (t >= T.clients) {
    return (
      <VSCode theme={LIGHT} folder={FOLDER} activity="codemcp" codemcp="active here" tabs={[{ label: "CodeMCP", page: "codemcp", active: true }]}>
        <ControlCenter theme={LIGHT} dialog={<RevokeClientDialog theme={LIGHT} at={T.revoke + RELEASE} until={T.confirm + RELEASE} />}>
          <Clients theme={LIGHT} clients={[{ name: "Claude", scopes: "Read", status: t >= T.confirm + RELEASE + 4 ? "revoked" : "active", used: "9 m ago" }]} />
        </ControlCenter>
      </VSCode>
    );
  }
  return (
    <VSCode theme={LIGHT} folder={FOLDER} activity="codemcp" codemcp={active ? "active here" : "inactive"} sideWidth={300} tabs={[{ label: "board.js", active: true }]}
      side={<CodeMcpSidebar theme={LIGHT} folder={FOLDER} state={active ? "active" : "elsewhere"} other="task-board-practice" auth="OAuth + Bearer" />}
      dialog={<ModalDialog theme={LIGHT} icon="warning" title={`Switch to ${FOLDER}?`} p={dialogP(t, T.activate + RELEASE, T.active + RELEASE)}
        body={<><div>Active now: task-board-practice<br />About to activate: {FOLDER}</div><div>Nothing running there will be stopped.</div></>}
        buttons={[{ a: "switch", label: "Activate here", main: true, focus: true }, { a: "stay", label: "Cancel" }]} />}>
      <Whole cut={4}><CodeEditor theme={LIGHT} code={boardBefore} size={13} /></Whole>
    </VSCode>
  );
};

/** The client asks for the same as at its first sign-in. */
const ASKED: ScopeName[] = ["read", "write", "execute", "network"];

const Consent = () => {
  const t = useT();
  const picked = t < T.clear + RELEASE ? ASKED : ASKED.filter((s) => s !== "network");
  return (
    <VSCode theme={LIGHT} folder={FOLDER} activity="codemcp" codemcp="active here" tabs={[{ label: "CodeMCP OAuth connection", page: "codemcp", active: true }]}>
      <ConsentPage theme={LIGHT} {...signIn} requested={ASKED} picked={picked} openedAt={T.consent} decidedAt={T.approve} scroll={372 * ramp(t, T.compared + 4, T.compared + 36, 0, 1, travel)} />
    </VSCode>
  );
};

/** The browser's page with the code of the second sign-in, below the code in VS Code. */
const ASKING: Box = { x: 984, y: 660, w: 840, h: 380 };

const IfSwitched = () => {
  const t = useT(), end = beat("bld.back").to;
  return t < T.open || t >= end ? null : <div style={{ position: "absolute", right: 96, top: 98, padding: "7px 20px 9px", borderRadius: 26, boxShadow: `inset 0 0 0 2px ${color.soft}`, font: `560 27px/36px ${font.ui}`, color: color.soft, opacity: span(t, T.open + 10, end) }}>If you switched windows</div>;
};

/** Who has to do this step, and what the others do instead. */
const WhoGrants = () => {
  const t = useT(), { from } = beat("bld.grant");
  return t < from || t >= T.chat + 4 ? null : <div style={{ position: "absolute", right: 96, top: 70, padding: "8px 24px 10px", borderRadius: 24, boxShadow: `inset 0 0 0 2px ${color.soft}`, font: `560 27px/34px ${font.ui}`, color: color.soft, opacity: span(t, from + 14, T.chat + 4) }}>OAuth client.<br />Local token: Edit it. OpenAI tunnel: skip.</div>;
};

const Grant = () => {
  const t = useT();
  if (t < T.open - 40 || t > T.chat + 60) return null;
  const right = { ...LOW, x: 1980 }, left = { ...LOW, x: -1800 };
  const claude: Box = { x: 344, y: 270, w: 1232, h: 770 };
  return (
    <>
      <Say id="bld.back" x={96} y={92} w={1728} from={T.open + 14} noteFrom={T.open + 26} />
      <Say id="bld.grant" x={96} y={92} w={1728} to={T.chat + 4} noteFrom={beat("bld.grant").from + 14} />
      <IfSwitched />
      <WhoGrants />
      <Window path={[{ at: 0, box: { ...LOW, y: 1130 } }, { at: T.open - 18, box: LOW, dur: 40 }, { at: T.toClaude, box: left }]}>{(w, h) => (
        <Screen name="build-project" w={w} h={h} size={[S, 480]} back="#FEFDF8" shots={[{ key: "project", at: 0, ui: <Cut><Project /></Cut>, view: { to: [0, 34, S, (S * LOW.h) / LOW.w], pad: 0 } }]}
          cursor={[
            { at: T.activate - 24, to: "side.activate", click: T.activate }, { at: T.active - 21, to: "switch", click: T.active, gone: T.active + 16, dur: 26 },
            { at: T.revoke - 26, to: "revoke1", click: T.revoke }, { at: T.confirm - 24, to: "confirm", click: T.confirm, gone: T.confirm + 12 },
          ]} />
      )}</Window>
      <Window path={[{ at: 0, box: { ...claude, x: 1980 } }, { at: T.toClaude, box: claude }, { at: T.consent, box: { ...claude, x: -1300 } }]}>{(w, h) => (
        <Screen name="build-connect" w={w} h={h} size={[1000, 625]} back="#FCFAF5" shots={[{ key: "connectors", at: 0, ui: <ClaudeConnectors address={ADDRESS} add={0} connect={T.connect + RELEASE} /> }]}
          cursor={[{ at: T.connect - 24, to: "connect", click: T.connect, gone: T.connect + 12 }]} />
      )}</Window>
      <Window path={[{ at: 0, box: right }, { at: T.consent, box: LOW }, { at: T.chat, box: left }]}>{(w, h) => (
        <><Screen name="build-consent" w={w} h={h} size={[S, 504]} back="#FEFDF8" shots={[{ key: "consent", at: 0, ui: <Cut><Consent /></Cut>, view: { to: [0, 34, S, (S * LOW.h) / LOW.w], pad: 0 } }]}
          marks={[{ at: T.same + 20, until: T.compared, to: "code", label: "Same code?", side: "top", pad: 6 }, ...["readBox", "writeBox", "executeBox"].map((to) => ({ at: T.keep, until: T.approve - 6, to, tone: "ink" as const, pad: 5 }))]}
          cursor={[{ at: T.clear - 24, to: "networkBox", click: T.clear }, { at: T.approve - 24, to: "approve", click: T.approve, gone: T.approve + 12, dur: 40 }]} />
        <Words from={T.keep} until={T.approve - 6} x={1230} y={188}>Keep Read, Write, Execute.</Words></>
      )}</Window>
      <Window path={[{ at: 0, box: { ...ASKING, x: 1980 } }, { at: T.same - 24, box: ASKING, dur: 40 }, { at: T.compared, box: { ...ASKING, x: 1980 }, dur: 34 }]}>{(w, h) => (
        <Screen name="build-same" w={w} h={h} size={[840, 380]} back="#fff" shots={[{ key: "waiting", at: 0, ui: <Browser address="https://calm-river-demo.trycloudflare.com/authorize"><SignInWaiting code={signIn.code} /></Browser> }]}
          marks={[{ at: T.same + 20, until: T.compared, to: "wait-code", pad: 6 }]} />
      )}</Window>
    </>
  );
};

// ---- Four requests, four decisions ------------------------------------------------------------------------------------------------------

/** One dark window from the first read to the passing tests: only what is in it changes. Its frame leaves VS Code's title and status bar out, to give the page the room. */
const DECIDE: Box = { x: 96, y: 196, w: 1728, h: 860 }, D = 1020, SHOWN = (D * DECIDE.h) / DECIDE.w;
const SMALL: Box = { x: 96, y: 336, w: 720, h: Math.round((720 * DECIDE.h) / DECIDE.w) };
/** Beside the chat the same window is narrower and shows the files that Claude reads. */
const ASIDE: Box = { x: 1028, y: 196, w: 796, h: 860 };
/** Title and first sentence scroll away while the shown code is read. */
const CODE_TOP = 92;

const added = (before: string, after: string): number[] => {
  const old = new Set(before.split("\n"));
  return after.split("\n").flatMap((l, i) => (old.has(l) || !l.trim() ? [] : [i + 1]));
};

const Decisions = () => {
  const t = useT();
  const page = (request: ApprovalRequest, openedAt: number, decidedAt: number, extra: { scroll?: number; anchors?: Record<string, string> }) => (
    <ApprovalPage theme={DARK} request={request} openedAt={openedAt} decidedAt={decidedAt} {...extra} />
  );
  const file = (code: string, before: string, at: number, first: number) => <Whole cut={7}><CodeEditor theme={DARK} code={code} first={first} fresh={added(before, code)} glow={1 - ramp(t, at + 20, at + 90, 0, 0.6)} size={14} /></Whole>;
  let tab: EditorTab = { label: "CodeMCP approval", page: "codemcp", active: true };
  let ui: ReactNode, terminal: number | undefined;
  const plain = (code: string, first = 1) => <Whole cut={7}><CodeEditor theme={DARK} code={code} first={first} size={14} /></Whole>;
  if (t < T.readFilter) { tab = { label: "board.js", active: true }; ui = plain(boardBefore, 24); }
  else if (t < T.filter) { tab = { label: "filter.js", active: true }; ui = plain(filterBefore); }
  else if (t < T.filterDone) ui = page({ tool: "edit_file", ...filterEdit }, T.filter, T.allowFilter, { scroll: CODE_TOP, anchors: { user: "currentUser" } });
  else if (t < T.board) { tab = { label: "filter.js", change: "M", active: true }; ui = file(filterAfter, filterBefore, T.filterDone, 1); }
  else if (t < T.boardDone) ui = page({ tool: "edit_file", ...boardEdit }, T.board, T.allowBoard, { scroll: CODE_TOP + 182 * ramp(t, T.restores - 34, T.restores - 4, 0, 1, travel), anchors: { button: "My tasks</button>", restores: "localStorage.getItem", saves: "localStorage.setItem" } });
  else if (t < T.tests) { tab = { label: "board.js", change: "M", active: true }; ui = file(boardAfter, boardBefore, T.boardDone, 25); }
  else if (t < T.testsDone) ui = page({ tool: "write_file", ...testFile }, T.tests, T.allowTests, { scroll: CODE_TOP, anchors: { name1: "\"My tasks shows only Maya's tasks\"", name2: "\"My tasks is still selected after a refresh\"" } });
  else if (t < T.run) { tab = { label: "my-tasks.test.js", change: "U", active: true }; ui = file(testFile.content, "", T.testsDone, 1); }
  else if (t < T.terminal) ui = page({ tool: "run_command", command }, T.run, T.allowRun, { anchors: { command } });
  else {
    tab = { label: "my-tasks.test.js", change: "U", active: true };
    ui = plain(testFile.content);
    terminal = 400 * ramp(t, T.terminal, T.terminal + 24, 0, 1, travel);
  }
  const shown = 1 + Math.floor(ramp(t, T.lines, T.pass - 4, 0, output.length - 1, even));
  return <Cut><VSCode theme={DARK} folder={FOLDER} activity="codemcp" codemcp="active here" changes={t < T.filterDone ? 0 : t < T.boardDone ? 1 : t < T.testsDone ? 2 : 3} tabs={[tab]}
    {...(terminal === undefined ? {} : { panelHeight: terminal, panel: <Terminal theme={DARK} title={`CodeMCP: ${command}`} lines={output} shown={shown} size={15} compact /> })}>{ui}</VSCode></Cut>;
};

/** Labels in the empty part of the shown code; places are in the pixels of the large window. */
const Words = ({ from, until, x, y, line, children }: { from: number; until: number; x: number; y: number; line?: string; children: string }) => {
  const t = useT();
  if (t < from || t >= until) return null;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: span(t, from, until) }}>
      {line && <svg width="100%" height="100%" style={{ position: "absolute", inset: 0 }}><path d={line} fill="none" stroke={color.clay} strokeWidth={3} strokeLinejoin="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - ramp(t, from, from + 20)} /></svg>}
      <div style={{ position: "absolute", left: x, top: y, padding: "8px 17px 10px", borderRadius: 9, background: color.clayFill, color: "#fff", font: `600 28px/34px ${font.ui}`, whiteSpace: "nowrap" }}>{children}</div>
    </div>
  );
};

/** The chat leaves and the editor takes its room. */
const GROW = beat("bld.ask").to - 10;

const Decide = () => {
  const t = useT();
  const end = beat("bld.run").to;
  if (t < T.chat || t > end + 60) return null;
  return (
    <>
      <Say id="bld.filter" x={96} y={92} w={1728} />
      <Say id="bld.board" x={96} y={92} w={1728} to={T.explain + 6} />
      {/* The headline was read before the illustration: it fades back whole. */}
      {t >= T.back + 4 && <div style={{ opacity: ramp(t, T.back + 4, T.back + 16) }}><Say id="bld.board" x={96} y={92} w={1728} from={T.back - 60} /></div>}
      <Say id="bld.tests" x={96} y={92} w={1728} />
      <Meaning />
      <Window dark path={[{ at: 0, box: { ...ASIDE, x: 2000 } }, { at: T.chat + 10, box: ASIDE }, { at: GROW, box: DECIDE, dur: 50 }, { at: T.explain, box: SMALL }, { at: T.back, box: DECIDE }, { at: end - 10, box: { ...DECIDE, x: -1800 }, dur: 44 }]}>{(w, h) => (
        <>
          <Screen name="build-decide" w={w} h={h} size={[D, SHOWN + 58]} back="#1D1D1B" shots={[{ key: "decide", at: 0, ui: <Decisions />, view: { to: [48, 34, 536, SHOWN], pad: 0 } }]}
            camera={[{ at: GROW, to: [0, 34, D, SHOWN], pad: 0, dur: 50 }]}
            marks={[
              { at: T.user, until: T.allowFilter - 6, to: "user", pad: 5 },
              { at: T.button, until: T.restores - 36, to: "button", label: "The new button", side: "top", pad: 5 },
              { at: T.restores, until: T.explain - 4, to: "restores", label: "Reads the saved choice", side: "top", pad: 5 }, { at: T.saves, until: T.explain - 4, to: "saves", pad: 5 },
              { at: T.names, until: T.allowTests - 6, to: "name1", pad: 5 }, { at: T.names + 40, until: T.allowTests - 6, to: "name2", pad: 5 },
              { at: T.command, until: T.allowRun - 6, to: "command", pad: 5 }, { at: T.directory, until: T.allowRun - 6, to: "directoryValue", label: "Where it runs", side: "right", pad: 5 },
              { at: T.pass, until: end - 14, to: "term.pass", label: "All four tests pass", side: "right", tone: "green", pad: 8 },
            ]}
            cursor={[
              { at: T.allowFilter - 26, to: "once", click: T.allowFilter, gone: T.allowFilter + 14 }, { at: T.allowBoard - 26, to: "once", click: T.allowBoard, gone: T.allowBoard + 14 },
              { at: T.allowTests - 26, to: "once", click: T.allowTests, gone: T.allowTests + 14 }, { at: T.allowRun - 26, to: "once", click: T.allowRun, gone: T.allowRun + 10 },
            ]} />
          <Words from={T.command + 4} until={T.allowRun - 6} x={560} y={363}>Exactly this command</Words>
          <Words from={T.user + 4} until={T.allowFilter - 6} x={800} y={470} line="M1420 367 V497 H1328">The current user, not a typed-in name</Words>
          <Words from={T.saves + 4} until={T.explain - 4} x={924} y={600} line="M954 432 V600">Saves it</Words>
        </>
      )}</Window>
    </>
  );
};

/** Everything that happens in the editor window. */
export const Workspace = () => <><Grant /><Decide /><Say id="bld.run" x={96} y={92} w={1728} /></>;
