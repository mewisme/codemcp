import files from "../../../demo/recorded/files.json";
import { useT } from "../../lib/clock";
import { ramp } from "../../lib/design";
import { beat } from "../../lib/timeline";
import { ControlCenter, Overview } from "../../surfaces/codemcp";
import { CodeEditor, CodeMcpSidebar, dialogP, EmptyEditor, Explorer, ExtensionPage, ExtensionsView, ModalDialog, VSCode, type InstallState } from "../../surfaces/vscode";
import { ChapterTitle } from "../../ui/Chapter";
import { Screen, type Rect } from "../../ui/Screen";
import { Say } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { Homes } from "./Homes";
import { T } from "./plan";

/** The window of the lesson: wide and low, so that the instruction has room above it. */
const SIZE: [number, number] = [1280, 585];
const WIDE = { x: 96, y: 250, w: 1728, h: 790 };
const LEFT = { x: 96, y: 250, w: 840, h: 790 }, RIGHT = { x: 984, y: 250, w: 840, h: 790 };
const DOWN = { y: 1130 };
/** The side bar with the start of the editor, as large as half the stage allows. */
const HALF: Rect = [0, 35, 460, 433];
/** The other window is a small one: its dialog stands over it and leaves its name in sight. */
const SMALL: [number, number] = [480, 585];
const theme = "light";

/** VS Code without a project, looking for CodeMCP. */
const Market = () => {
  const t = useT();
  const typed = "CodeMCP".slice(0, Math.floor(ramp(t, T.type, T.typed, 0, 7, (x) => x)));
  const state: InstallState = t < T.found ? "none" : t < T.install + 6 ? "found" : t < T.installed ? "installing" : "installed";
  return (
    <VSCode theme={theme} folder="" branch={false} activity="extensions" {...(state === "installed" ? { codemcp: "no active workspace" as const } : {})}
      side={<ExtensionsView query={typed} focus={t < T.install} state={state} theme={theme} />} tabs={state === "none" ? [] : [{ label: "Extension: CodeMCP", page: "extension", active: true }]}>
      {state === "none" ? <EmptyEditor theme={theme} /> : <ExtensionPage state={state} theme={theme} />}
    </VSCode>
  );
};

/** The project window, from the trust question to Control Center. */
const Project = () => {
  const t = useT();
  const own = t >= T.icon + 5, active = t >= T.active, center = t >= T.openCc + 5;
  const ask = dialogP(t, T.trustAsk, T.trust + 5);
  return (
    <VSCode theme={theme} folder="task-board" activity={own ? "codemcp" : "explorer"} codemcp={active ? "active here" : "no active workspace"} restricted={t < T.trust + 8}
      side={own ? <CodeMcpSidebar folder="task-board" state={active ? "active" : "inactive"} theme={theme} /> : <Explorer folder="task-board" selected="src/filter.js" theme={theme} />}
      tabs={[{ label: "filter.js", active: !center }, ...(center ? [{ label: "CodeMCP", page: "codemcp" as const, active: true }] : [])]}
      dialog={<ModalDialog theme={theme} p={ask} icon="shield" title="Do you trust the authors of the files in this folder?"
        body={<><span>Code provides features that may automatically execute files in this folder.</span><span>If you don't trust the authors of these files, we recommend to continue in restricted mode as the files may be malicious.</span></>}
        buttons={[{ a: "dialog.yes", label: "Yes, I trust the authors", detail: "Trust folder and enable all features", main: true }, { a: "dialog.no", label: "No, I don't trust the authors", detail: "Open folder in restricted mode" }]} />}>
      {center ? <ControlCenter theme={theme} section="overview"><Overview theme={theme} active /></ControlCenter> : <CodeEditor code={files.practice["src/filter.js"].before} theme={theme} size={15} />}
    </VSCode>
  );
};

/** Another window on the same computer. */
const Notes = () => {
  const t = useT();
  const ask = dialogP(t, T.tryNotes + 5, T.cancel + 5);
  return (
    <VSCode theme={theme} folder="notes" activity="codemcp" codemcp="inactive" side={<CodeMcpSidebar folder="notes" state="elsewhere" other="task-board" theme={theme} />} tabs={[{ label: "ideas.md", active: true }]}
      dialog={<ModalDialog theme={theme} p={ask} icon="warning" width={400} title="Switch to notes?" body={<><span>Active now: task-board<br />About to activate: notes</span><span>Nothing running there will be stopped.</span></>}
        buttons={[{ a: "dialog.activate", label: "Activate here", main: true, focus: true }, { a: "dialog.cancel", label: "Cancel" }]} />}>
      <CodeEditor code={"# Ideas\n"} language="md" theme={theme} size={15} />
    </VSCode>
  );
};

export const Activate = () => {
  const t = useT();
  return (
    <>
      <ChapterTitle id="activate" />
      {(["act.install", "act.trust", "act.click", "act.check", "act.one", "act.where"] as const).map((id) => (
        <Say key={id} id={id} x={96} y={92} w={1728} {...(id === "act.install" ? { from: T.window + 22, noteFrom: T.window + 30 } : {})} />
      ))}

      <Homes />
      <Window path={[{ at: 0, box: { ...WIDE, ...DOWN } }, { at: T.window, box: WIDE, dur: 44 }, { at: T.split, box: LEFT }, { at: T.apart, box: { ...LEFT, x: -900 }, dur: 34 }]}>
        {(w, h) => (
          <Screen
            name="activate" w={w} h={h} size={SIZE}
            shots={[{ key: "market", at: 0, ui: <Market />, view: { to: [0, 0, 640, 293], pad: 0 } }, { key: "project", at: T.folder, ui: <Project /> }]}
            camera={[
              { at: T.found + 8, to: [301, 70, 780, 356], pad: 0 }, { at: T.installed + 4, to: "full" },
              { at: T.trustAsk + 8, to: "dialog", pad: 22 }, { at: T.trust + 14, to: "full" },
              { at: T.icon - 68, to: [0, 35, 640, 292], pad: 0 },
              { at: T.openCc + 14, to: [300, 35, 720, 329], pad: 0 }, { at: T.ready - 52, to: [560, 35, 720, 329], pad: 0 },
              { at: T.split, to: HALF, pad: 0, dur: 46 },
            ]}
            marks={[
              { at: T.installed + 34, until: beat("act.install").to - 6, to: "activity.codemcp", label: "CodeMCP", side: "right" },
              { at: T.active + 14, until: beat("act.click").to - 4, to: "side.state", tone: "green" },
              { at: T.name, until: T.ready - 46, to: "cc-workspace" },
              { at: T.ready, until: beat("act.check").to - 8, to: "cc-ready", tone: "green" },
              { at: T.still, until: T.apart, to: "side.state", tone: "green" },
            ]}
            cursor={[
              { at: T.install - 24, to: "ext.install", click: T.install, gone: T.installed },
              { at: T.trust - 26, to: "dialog.yes", click: T.trust },
              { at: T.icon - 24, to: "activity.codemcp", click: T.icon },
              { at: T.activate - 26, to: "side.activate", click: T.activate },
              { at: T.openCc - 24, to: "side.openCc", click: T.openCc, gone: T.openCc + 24 },
            ]}
          />
        )}
      </Window>

      {t >= T.split && (
        <Window path={[{ at: 0, box: { ...RIGHT, x: 1980 } }, { at: T.split, box: RIGHT, dur: 46 }, { at: T.apart, box: { ...RIGHT, x: 1980 }, dur: 34 }]}>
          {(w, h) => (
            <Screen
              name="activate-notes" w={w} h={h} size={SMALL}
              shots={[{ key: "notes", at: 0, ui: <Notes />, view: { to: HALF, pad: 0 } }]}
              cursor={[{ at: T.tryNotes - 24, to: "side.activate", click: T.tryNotes, gone: T.tryNotes + 10 }, { at: T.cancel - 28, to: "dialog.cancel", click: T.cancel, gone: T.cancel + 20 }]}
            />
          )}
        </Window>
      )}

    </>
  );
};
