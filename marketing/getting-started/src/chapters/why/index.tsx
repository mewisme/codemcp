import type { ReactNode } from "react";
import { AbsoluteFill } from "remotion";
import { color, ramp } from "../../lib/design";
import { useT } from "../../lib/clock";
import { beat } from "../../lib/timeline";
import { Board } from "../../surfaces/board";
import { Browser, Chat, type ChatItem } from "../../surfaces/clients";
import { CodeEditor, Terminal, VSCode } from "../../surfaces/vscode";
import files from "../../../demo/recorded/files.json";
import terminal from "../../../demo/recorded/terminal.json";
import { Screen } from "../../ui/Screen";
import { Signal, way } from "../../ui/Signal";
import { Say, type, Words } from "../../ui/Type";
import { Window, type Glide } from "../../ui/Window";
import { Bench, Run, type Row } from "./Bench";
import { Errand, type Load, type Stop } from "./Errand";
import { Keys } from "./Keys";
import { T } from "./plan";
import { answer, errors, fixes, request } from "./text";

const URL = "http://localhost:4173";
const LOW = 400, HIGH = 244, TALL = 790, SHORT = 630, OFF = 1130;
/** Interface px across the chat window: its code is 22 px high on screen. */
const CHAT = 404;
const chatBox = (y: number, h: number = TALL) => ({ x: 96, y, w: 620, h });
const sideBox = (y: number) => ({ x: 1000, y, w: 824, h: SHORT });
const benchBox = (y: number) => ({ x: 1144, y, w: 680, h: TALL });
const laps = T.laps, whole = laps.filter((l) => l.grab < 1e8);

/** An interface `width` px wide, enlarged to fill its window. In this chapter windows are felt, not read: the words stand beside them. */
const Fit = ({ w, h, width, children }: { w: number; h: number; width: number; children: ReactNode }) => (
  <div data-small data-crop style={{ position: "absolute", left: 0, top: 0, width, height: (h * width) / w, transform: `scale(${w / width})`, transformOrigin: "0 0" }}>{children}</div>
);

/** Middle of the Copy button of the newest code, which always ends just above the message box. */
const copyY = (lines: number): number => HIGH + TALL - (180 + 22.3 * lines) * (620 / CHAT);
const COPY = 640, PASTE = { x: 1330, y: 400 }, SHELL = { x: 1330, y: 868 }, ERROR = { x: 1560, y: 930 }, BOX = { x: 330, y: 935 };
const stops: Stop[] = [
  { at: T.keys, leave: T.keys, x: 930, y: 1120, bow: 0 },
  ...laps.flatMap((l, i): Stop[] => [
    { at: l.copy, leave: l.copy + (i ? 4 : 12), x: COPY, y: copyY(i ? 1 : 8), press: true, bow: i ? -330 : -190 },
    { at: l.paste, leave: l.paste + (i ? 3 : 8), ...PASTE, press: true },
    { at: l.run, leave: l.error, ...SHELL },
    ...(l.grab < 1e8 ? [{ at: l.grab, leave: l.grab + (i ? 3 : 8), ...ERROR, press: true, bow: 90 }, { at: l.back, leave: l.send, ...BOX, press: true }] : []),
  ]),
];
const loads: Load[] = laps.flatMap((l): Load[] => [{ from: l.copy, to: l.paste, kind: "code" }, ...(l.grab < 1e8 ? [{ from: l.grab, to: l.back, kind: "error" as const }] : [])]);

const errand: ChatItem[] = [
  { kind: "user", at: T.send, text: request },
  { kind: "code", at: T.answer, file: "filter.js", code: answer, copied: laps[0]!.copy },
  ...whole.flatMap((l, i): ChatItem[] => [{ kind: "user", at: l.send, text: errors[i]! }, { kind: "code", at: l.reply, file: "filter.js", code: fixes[i]!, copied: laps[i + 1]!.copy }]),
];
const helped: ChatItem[] = [
  { kind: "user", at: T.ask, text: request },
  { kind: "tool", at: T.joined, detail: "edit_file · src/filter.js", states: [{ at: T.joined, label: "Working", look: "run" }, { at: T.edit, label: "Changed", look: "ok" }] },
  { kind: "tool", at: T.test, detail: "run_command · npm test", states: [{ at: T.test, label: "Working", look: "run" }, { at: T.test + 24, label: "Passed", look: "ok" }] },
];

const file = files.build["src/filter.js"];
const pasted: Row[] = [
  ...file.before.trimEnd().split("\n").map((text): Row => ({ text, until: laps[0]!.paste })),
  ...laps.slice(1).map((l, i): Row => ({ text: fixes[i]!, at: l.paste })).reverse(),
  ...answer.split("\n").map((text): Row => ({ text, at: laps[0]!.paste })),
];
const tested = terminal.build.filter((q) => /^(\$|✔|ℹ (pass|fail))/.test(q));

const gap = way([[716, LOW + 80], [1000, LOW + 80]]);
const chatPath: Glide[] = [{ at: 0, box: chatBox(OFF, SHORT) }, { at: T.rise, box: chatBox(LOW, SHORT), dur: 44 }, { at: T.stage, box: chatBox(HIGH) }, { at: T.drop, box: chatBox(OFF), dur: 40 }];

export const Why = () => {
  const t = useT();
  const lap = laps.findLastIndex((l) => t >= l.run), l = laps[Math.max(lap, 0)]!;
  const keysY = ramp(t, T.keys, T.keys + 34, 1120, 580) + ramp(t, T.drop, T.drop + 26, 0, 560, (x) => x * x);
  const ask = beat("why.ask"), connect = beat("why.connect"), tease = beat("why.tease"), lets = beat("why.lets");
  return (
    <AbsoluteFill>
      <Window path={[{ at: 0, box: sideBox(OFF) }, { at: T.rise + 6, box: sideBox(LOW), dur: 44 }, { at: T.stage, box: { ...sideBox(HIGH), x: 1960 } }]}>{(w, h) => <Fit w={w} h={h} width={634}><Browser address={URL}><Board /></Browser></Fit>}</Window>
      <Window dark path={[{ at: 0, box: benchBox(OFF) }, { at: T.stage + 10, box: benchBox(HIGH) }, { at: T.drop + 3, box: benchBox(OFF), dur: 40 }]}>
        {(w, h) => <Fit w={w} h={h} width={440}><Bench file="filter.js" rows={pasted} terminal={lap < 0 ? <span>&gt;</span> : <Run key={lap} typed={l.run} answered={l.error} text={errors[lap]!} picked={l.grab} />} /></Fit>}
      </Window>
      <Window path={chatPath}>{(w, h) => <Fit w={w} h={h} width={CHAT}><Chat app="AI chat" size={16} items={errand} /></Fit>}</Window>
      <Signal way={gap} line={{ at: T.rise + 24, dur: 40, dashed: true }} gone={T.stage} moves={[
        { at: ask.from - 20, dur: 1, to: 0.0001 },
        ...T.tries.flatMap((q) => [{ at: q, dur: 30, to: 0.5 }, { at: q + 30, dur: 4, to: 0.47, tone: "red" as const, mark: "refused" as const }, { at: q + 66, dur: 20, to: 0.0001, undo: true }]),
      ]} />
      <Words text={ask.title} from={ask.from + 4} to={T.stage + 10} style={{ ...type.chapter, position: "absolute", left: 96, top: 130, width: 1500 }} />

      <Say id="why.loop" x={96} y={92} w={1728} />
      <div style={{ position: "absolute", left: 732, top: keysY }}><Keys copies={laps.flatMap((q) => [q.copy, q.grab]).filter((q) => q < 1e8)} pastes={laps.flatMap((q) => [q.paste, q.back]).filter((q) => q < 1e8)} /></div>
      <Errand stops={stops} loads={loads} gone={T.drop - 4} />

      <Window path={[{ at: 0, box: chatBox(OFF, SHORT) }, { at: T.windows, box: chatBox(LOW, SHORT) }, { at: T.clear, box: chatBox(OFF, SHORT), dur: 36 }]}>{(w, h) => <Fit w={w} h={h} width={CHAT}><Chat app="AI chat" size={16} connector={T.windows} items={helped} /></Fit>}</Window>
      <Window dark path={[{ at: 0, box: sideBox(OFF) }, { at: T.windows + 6, box: sideBox(LOW) }, { at: T.clear, box: sideBox(OFF), dur: 36 }]}>
        {(w) => (
          <Fit w={w} h={SHORT} width={650}>
            <VSCode theme="dark" folder="task-board" activity="explorer" codemcp="active here" changes={t < T.edit ? 0 : 1} tabs={[{ label: "filter.js", active: true, change: t < T.edit ? undefined : "M" }]}
              panelHeight={190} panel={<Terminal theme="dark" title="npm test" lines={tested} shown={t < T.test ? 0 : 1 + Math.max(0, Math.floor((t - T.test - 14) / 4))} />}>
              <CodeEditor theme="dark" code={t < T.edit ? file.before : file.after} fresh={t < T.edit ? [] : [6]} glow={1 - 0.6 * ramp(t, T.edit + 20, T.edit + 60)} />
            </VSCode>
          </Fit>
        )}
      </Window>
      <Signal way={gap} line={{ at: T.windows + 40 }} gone={T.clear - 4} moves={[{ at: T.reach, dur: T.joined - T.reach, to: 1 }, { at: T.test + 30, dur: 26, to: 0, tone: "green" }]} />
      <Words text={connect.title} from={connect.from + 14} to={T.clear + 14} style={{ ...type.chapter, position: "absolute", left: 96, top: 130, width: 1500 }} />

      <Words text={tease.title} from={tease.from + 4} to={T.sink + 14} style={{ ...type.say, position: "absolute", left: 96, top: 92 }} />
      <Words text={tease.note!} from={tease.from + 24} to={tease.to} step={1.5} style={{ ...type.note, position: "absolute", left: 96, top: 166 }} />
      <Window path={[{ at: 0, box: { x: 250, y: OFF, w: 1420, h: 790 } }, { at: T.board, box: { x: 250, y: HIGH, w: 1420, h: 790 } }, { at: T.sink, box: { x: 250, y: OFF, w: 1420, h: 790 }, dur: 36 }]}>
        {() => <Screen name="why-tease" w={1420} h={790} size={[1200, 667]} back={color.paper} shots={[{ key: "app", at: T.board, ui: <App /> }]} cursor={[{ at: T.mine - 24, to: "myTasks", click: T.mine, dur: 36 }, { at: T.refresh - 22, to: "reload", click: T.refresh, gone: T.fresh, dur: 38 }]} />}
      </Window>

      <Words text={lets.title} from={T.lets} to={lets.to - 6} step={4} style={{ ...type.chapter, font: type.chapter.font.replace("88px/96px", "112px/124px"), position: "absolute", left: 0, top: 470, width: 1920, textAlign: "center" }} />
    </AbsoluteFill>
  );
};

/** The finished app: filtered, then loaded again with the filter still on. */
const App = () => {
  const t = useT();
  return <Browser address={URL} reload={T.refresh}>{t < T.refresh + 6 ? <Board feature mine={T.mine} /> : t >= T.fresh && <Board feature mine joy={T.fresh + 24} />}</Browser>;
};
