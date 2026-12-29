import consent from "../../../demo/recorded/consent.json" with { type: "json" };
import terminal from "../../../demo/recorded/terminal.json" with { type: "json" };
import { practice } from "../../../demo/feature.mjs";
import { ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Screen, type CursorMove, type Mark } from "../../ui/Screen";
import { Window } from "../../ui/Window";
import { ApprovalPage, ConsentPage, PRINCIPAL, type ApprovalRequest } from "../../surfaces/decision";
import { Terminal, VSCode } from "../../surfaces/vscode";
import { after, before, File, FOLDER } from "./desk";
import { K, N, R, V, W, X } from "./plan";

/** A narrow editor, so that a request and its three answers are large enough to read together. */
const SIZE: [number, number] = [700, 470];
const BOX = { x: 96, y: 232, w: 1216, h: 816 };
const THEME = "light";

interface Ask { request: ApprovalRequest; from: number; decided: number; to: number; scroll?: { at: number; by: number }; anchors?: Record<string, string> }
const ASKS: Ask[] = [
  { request: { tool: "edit_file", ...practice.denied }, from: W.page, decided: W.deny, to: W.file, scroll: { at: W.line, by: 80 }, anchors: { bad: '\\"Maya\\"' } },
  { request: { tool: "edit_file", ...practice.revised }, from: V.page, decided: V.once, to: V.file, scroll: { at: V.line, by: 80 }, anchors: { good: "currentUser" } },
  { request: { tool: "run_command", ...practice.command }, from: X.page, decided: X.once, to: X.run, scroll: { at: X.where - 36, by: 126 }, anchors: { command: practice.command.command } },
  { request: { tool: "ast_grammar_install", ...practice.network }, from: N.page, decided: N.once, to: N.stored, scroll: { at: N.what - 6, by: 62 } },
  { request: { tool: "debug_breakpoint_add", ...practice.control }, from: K.page, decided: K.once, to: K.dot - 8 },
];

const words = consent.practice.before;
const value = (label: string): string => words[words.indexOf(label) + 1]!;
const LANDED = V.file + 12;

/** Everything the practice window shows, lesson after lesson: the file, a page over it, the terminal under it. */
const Practice = () => {
  const t = useT();
  const ask = ASKS.find((a) => t >= a.from && t < a.to);
  const signIn = t >= K.consent;
  const page = signIn ? "CodeMCP OAuth connection" : ask ? "CodeMCP approval" : undefined;
  const changed = t >= LANDED;
  const panel = ramp(t, X.run, X.run + 16) * (t < N.page ? 1 : 0);
  const reading = t >= R.scan && t < W.page ? 1 + Math.floor(ramp(t, R.scan, R.done, 0, 5.99, (x) => x)) : undefined;
  const found = t < W.page ? { at: R.done } : { at: W.same };
  return (
    <VSCode theme={THEME} folder={FOLDER} activity="codemcp" codemcp="active here" changes={changed ? 1 : 0} panelHeight={318 * panel}
      panel={panel > 0 && <Terminal theme={THEME} compact lines={terminal.practice} title={`CodeMCP: ${practice.command.command}`} shown={t < X.run + 16 ? 1 : Math.round(ramp(t, X.run + 20, X.passed - 6, 4, terminal.practice.length, (x) => x))} />}
      tabs={[{ label: "filter.js", active: !page, change: changed ? "M" : undefined }, ...(page ? [{ label: page, page: "codemcp" as const, active: true }] : [])]}>
      {signIn ? (
        <ConsentPage theme={THEME} client="Practice client" workspace={FOLDER} code={words.find((x) => /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(x))!} redirect={value("Redirect address")} startedAt={value("Started at")}
          picked={t >= K.tick ? ["read", "control"] : ["read"]} openedAt={K.consent} scroll={462} />
      ) : ask ? (
        <ApprovalPage theme={THEME} request={ask.request} workspace={FOLDER} principal={PRINCIPAL.practice} openedAt={ask.from} decidedAt={ask.decided} anchors={ask.anchors}
          scroll={ask.scroll && ask.scroll.by * ramp(t, ask.scroll.at, ask.scroll.at + 36, 0, 1, travel)} />
      ) : changed ? (
        <File theme={THEME} text={after} size={12.2} landed={LANDED} breakpoint={t >= K.dot ? K.dot : undefined} />
      ) : (
        <File theme={THEME} text={before} size={t < V.page ? 16 : 12.2} current={reading} parts={[{ line: 6, text: "return tasks;", a: "found", tone: t >= found.at && t < V.in ? "green" : undefined, p: ramp(t, found.at, found.at + 14) }]} />
      )}
    </VSCode>
  );
};

const MARKS: Mark[] = [
  { at: W.mark, until: W.file - 4, to: "bad", pad: 4 },
  { at: V.mark, until: V.file - 4, to: "good", pad: 4, tone: "green" },
  { at: X.command, until: X.where - 40, to: "command", label: "Exactly this command", side: "right", pad: 5 },
  { at: X.where, until: X.run - 4, to: "directoryValue", label: "In this folder", side: "right", pad: 4 },
  { at: X.passed, until: N.page, to: "term.pass", label: "Both tests pass", side: "right", tone: "green", pad: 5 },
  { at: N.none, until: N.stored - 4, to: "nodata", pad: 6 },
  { at: K.what, until: K.dot - 12, to: "what", pad: 6 },
  { at: K.dot + 12, until: K.consent, to: "breakpoint", pad: 5, tone: "green" },
  { at: K.all, until: K.out + 30, to: "willGrant", pad: 3 },
];
const press = (at: number, click: number, to = "once"): CursorMove => ({ at, to, click, gone: click + 14 });
const CURSOR: CursorMove[] = [press(W.cursor, W.deny, "deny"), press(V.cursor, V.once), press(X.cursor, X.once), press(N.cursor, N.once), press(K.cursor, K.once), press(K.tickCursor, K.tick, "controlBox")];

/** One window for all five lessons. Only what it shows changes. */
export const PracticeWindow = () => (
  <Window path={[{ at: 0, box: { ...BOX, x: -1260 } }, { at: R.in, box: BOX, dur: 40 }, { at: K.out, box: { ...BOX, y: 1130 }, dur: 20 }]}>
    {(w, h) => <Screen name="dec-practice" w={w} h={h} size={SIZE} shots={[{ key: "practice", at: 0, ui: <Practice /> }]} marks={MARKS} cursor={CURSOR} />}
  </Window>
);
