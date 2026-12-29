import { practice } from "../../../demo/feature.mjs";
import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Signal, way } from "../../ui/Signal";
import { Say } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { Chat } from "../../surfaces/clients";
import { Person, Said } from "./desk";
import { paper, Verdicts } from "./kit";
import { K, N, R, V, W, X } from "./plan";

const COLUMN = { x: 1372, w: 452 };
const TEXT = "Don't hard-code Maya. Use currentUser.";

/** What each lesson means, in the column beside the practice window. */
export const Beside = () => (
  <>
    {["dec.read", "dec.deny", "dec.revise", "dec.execute", "dec.network", "dec.control"].map((id) => <Say key={id} id={id} x={96} y={92} w={1700} />)}

    <Said {...COLUMN} y={262} at={R.ask} out={R.out} who="You ask">Which tasks does the board show?</Said>
    <Said {...COLUMN} y={480} at={R.answer} out={R.out} who="The chat answers">All of them.</Said>
    <Verdicts {...COLUMN} y={640} left at={R.calm} until={R.out + 12} v="runs">Runs without asking</Verdicts>
    <Verdicts {...COLUMN} y={694} left at={R.calm + 24} until={R.out + 12} v="runs">Nothing changed</Verdicts>

    <Said {...COLUMN} y={262} at={W.mark + 10} out={W.whoOut} who="The rule names one person">Who would see their own tasks?</Said>
    <Person {...COLUMN} y={470} at={W.who} out={W.whoOut} name="Maya" sees="sees Maya's tasks" ok />
    <Person {...COLUMN} y={600} at={W.theo} out={W.whoOut} name="Theo" sees="sees Maya's tasks" ok={false} />
    <Said {...COLUMN} y={262} at={W.answer} out={W.file} who="So the answer is">Deny.</Said>
    <Said {...COLUMN} y={262} at={W.file + 6} out={W.out} who="The chat hears" tone={color.red}>ApprovalDenied: the user denied this action</Said>
    <Verdicts {...COLUMN} y={494} left at={W.same} until={W.out + 12} v="runs">The file is unchanged</Verdicts>

    <Said {...COLUMN} y={262} at={V.away + 24} out={V.file} who="You wrote">{TEXT}</Said>
    <Person {...COLUMN} y={500} at={V.mark + 10} out={V.file} name="Maya" sees="sees Maya's tasks" ok />
    <Person {...COLUMN} y={630} at={V.mark + 34} out={V.file} name="Theo" sees="sees Theo's tasks" ok />
    <Said {...COLUMN} y={262} at={V.saved} out={V.out} who="In the practice folder" tone={color.green}>Changed and saved.</Said>

    <Said {...COLUMN} y={262} at={X.command} out={X.run} who="Two things to check">What runs, and where.</Said>
    <Said {...COLUMN} y={262} at={X.run + 16} out={X.out} who="It ran in">The Terminal panel</Said>

    <Download />

    <Said {...COLUMN} y={262} at={K.what} out={K.dot} who="It changes the editor">One breakpoint</Said>
    <Said {...COLUMN} y={262} at={K.dot + 14} out={K.consent} who="Done" tone={color.green}>Breakpoint set at line 6.</Said>
    <Said {...COLUMN} y={262} at={K.consent + 14} out={K.out} who="On the sign-in page">Control ticks everything.</Said>
  </>
);

/** The answer is typed in the chat, in front of the practice window. */
export const Reply = () => {
  const box = { x: 620, y: 330, w: 1204, h: 660 };
  return (
    <Window path={[{ at: 0, box: { ...box, x: 1980 } }, { at: V.in, box, dur: 32 }, { at: V.away, box: { ...box, x: 1980 }, dur: 32 }]}>
      {(w, h) => (
        <Screen name="dec-reply" w={w} h={h} size={[700, 384]} shots={[{ key: "chat", at: 0, ui: (
          <Chat app="Practice client" connector={0} typed={[{ from: V.type, to: V.typed, send: V.send, text: TEXT }]} items={[
            { at: 0, kind: "user", text: "Let me show only my tasks." },
            { at: 0, kind: "tool", detail: `edit_file · ${practice.denied.path}`, states: [{ at: 0, label: "ApprovalDenied", look: "no" }] },
            { at: V.send, kind: "user", text: TEXT },
          ]} />
        ) }]} />
      )}
    </Window>
  );
};

const DOWNWARD = way([[COLUMN.x + COLUMN.w / 2, 430], [COLUMN.x + COLUMN.w / 2, 730]]);
/** One file comes down, from a named place to CodeMCP's own storage. The project is not on its way. */
const Download = () => {
  const t = useT();
  if (t < N.page || t > N.out + 24) return null;
  const side = (1 - ramp(t, N.page, N.page + 34, 0, 1, travel)) * 620 + ramp(t, N.out, N.out + 18, 0, 1, travel) * 620;
  const stored = ramp(t, N.stored, N.stored + 16);
  return (
    <div style={{ position: "absolute", inset: 0, transform: `translateX(${side}px)` }}>
      <Place y={250} icon="cloud" name="GitHub release" sub="stencil-hq/wasm-grammars" tone={color.ink} />
      <Signal way={DOWNWARD} line={{ at: N.page, dur: 1 }} moves={[{ at: N.page + 34, dur: 20, to: 0.42, mark: "wait" }, { at: N.fetch, dur: 50, to: 1, tone: "green" }]} />
      <Place y={730} icon="package" name="CodeMCP's storage" sub={stored > 0 ? "vue grammar, verified" : "outside your project"} tone={stored > 0.5 ? color.green : color.ink} />
      <Verdicts {...COLUMN} y={944} at={N.stored + 10} until={N.out + 10} v="runs">Project unchanged</Verdicts>
    </div>
  );
};
const Place = ({ y, icon, name, sub, tone }: { y: number; icon: string; name: string; sub: string; tone: string }) => (
  <div style={{ ...paper, position: "absolute", left: COLUMN.x, top: y, width: COLUMN.w, height: 180, padding: "26px 32px", boxSizing: "border-box", whiteSpace: "nowrap" }}>
    <Icon name={icon} size={38} color={tone} />
    <div style={{ marginTop: 4, font: `600 33px/42px ${font.title}`, letterSpacing: "-0.015em", color: color.ink }}>{name}</div>
    <div style={{ font: `450 27px/36px ${font.ui}`, color: tone === color.green ? color.green : color.soft }}>{sub}</div>
  </div>
);
