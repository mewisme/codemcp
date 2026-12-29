import { useT } from "../../lib/clock";
import { beat } from "../../lib/timeline";
import { Screen } from "../../ui/Screen";
import { Say } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { Chat, type ChatItem } from "../../surfaces/clients/index";
import { T } from "./plan";

const REQUEST = "Add a \"My tasks\" filter. Keep it selected when I refresh the page, and test that it works.";
const read = (at: number, ok: number, file: string): ChatItem => ({ kind: "tool", at, detail: `read_file · ${file}`, states: [{ at: at + 6, label: "Running", look: "run" }, { at: ok, label: "Read", look: "ok" }] });

/** The request goes out. Claude reads two files; the editor beside it (in Workspace) shows which. */
const Ask = () => {
  const t = useT(), end = beat("bld.ask").to;
  if (t < T.chat || t > end + 50) return null;
  const items: ChatItem[] = [
    { kind: "user", at: T.send, text: REQUEST }, read(T.readBoard, T.readBoardOk, "src/board.js"), read(T.readFilter, T.readFilterOk, "src/filter.js"),
    { kind: "say", at: T.say, text: "The board already takes `onlyMine`. I'll start with the rule in `src/filter.js`." },
  ];
  return (
    <>
      <Say id="bld.ask" x={96} y={92} w={1728} />
      <Window path={[{ at: 0, box: { x: 1960, y: 196, w: 900, h: 860 } }, { at: T.chat, box: { x: 96, y: 196, w: 900, h: 860 } }, { at: end - 12, box: { x: -960, y: 196, w: 900, h: 860 }, dur: 44 }]}>{(w, h) => (
        <Screen name="build-ask" w={w} h={h} size={[640, 612]} back="#FCFAF5" shots={[{ key: "chat", at: 0, ui: <Chat app="Claude" title="task-board" connector={0} items={items} typed={[{ from: T.typeFrom, to: T.typeTo, send: T.send, text: REQUEST }]} /> }]}
          cursor={[{ at: T.send - 21, to: "send", click: T.send, gone: T.send + 12 }]} />
      )}</Window>
    </>
  );
};

/** Low and wide: the answer alone, under the board it is about. */
const LINE = { x: 96, y: 752, w: 1728, h: 300 };

/** The answer arrives in the chat where the request was made. */
const Answer = () => {
  const t = useT();
  if (t < T.result) return null;
  const items: ChatItem[] = [{ kind: "say", at: T.answer, speed: 1.5, text: "Done. **My tasks** shows only your tasks and stays selected after a refresh. All four tests pass." }];
  return (
    <>
      <Say id="bld.result" x={96} y={92} w={1728} from={T.result + 24} to={T.leave + 10} />
      <Window path={[{ at: 0, box: { ...LINE, y: 1130 } }, { at: T.result + 4, box: LINE, dur: 40 }, { at: T.leave, box: { ...LINE, y: 1130 }, dur: 34 }]}>{(w, h) => (
        <Screen name="build-answer" w={w} h={h} size={[860, 420]} back="#FCFAF5" shots={[{ key: "answer", at: 0, view: { to: [0, 0, 860, 149], pad: 0 }, ui: <div data-crop="answer" style={{ position: "absolute", inset: 0 }}><Chat app="Claude" title="task-board" connector={0} items={items} /></div> }]} />
      )}</Window>
    </>
  );
};

/** The chat at both ends of the feature. */
export const Talk = () => <><Ask /><Answer /></>;
