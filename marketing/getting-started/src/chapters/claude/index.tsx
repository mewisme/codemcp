import { color, ramp, span, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Browser, Chat, ClaudeConnectors, SignInWaiting } from "../../surfaces/clients";
import { ApplyDialog, Authentication, ControlCenter, Overview } from "../../surfaces/codemcp";
import { ConsentPage } from "../../surfaces/decision";
import { ChapterTitle } from "../../ui/Chapter";
import { Screen } from "../../ui/Screen";
import { Say, type } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { Compare } from "./Compare";
import { ANSWER, CODE, HOST, QUESTION, URL } from "./facts";
import { Meanings } from "./Meanings";
import { T } from "./plan";
import { Renewed } from "./Renewed";
import { Readme, Shell } from "./Shell";
import { Slip } from "./stage";

const WIDE = { x: 96, y: 262, w: 1728, h: 776 };
const LEFT = { x: 96, y: 262, w: 850, h: 440 }, RIGHT = { x: 974, y: 262, w: 850, h: 440 };
const CHAT = { w: 760, h: 796, z: 1.36 };

const Pages = () => {
  const t = useT(), O = T.oauth;
  const scroll = ramp(t, O.ready, O.ready + 50, 0, 420, travel);
  return (
    <Shell oauth={t >= O.ready}>
      <ControlCenter theme="light" section={t >= O.page ? "access" : "overview"} menu={t >= O.access && t < O.page} scroll={scroll} dialog={<ApplyDialog theme="light" at={O.dialog} until={O.apply} turn="on" />}>
        {t >= O.page ? <Authentication theme="light" oauth={t >= O.turnOn} saved={t >= O.ready} address={t >= O.ready ? HOST : undefined} copied={t >= T.url.copy} /> : <Overview theme="light" active />}
      </ControlCenter>
    </Shell>
  );
};

/** Turn OAuth on and take the address. */
const TurnOn = () => {
  const O = T.oauth, U = T.url;
  return (
    <Window path={[{ at: 0, box: { ...WIDE, y: 1130 } }, { at: O.enter, box: WIDE }, { at: U.leave, box: { ...WIDE, x: -1950 } }]}>{(w, h) => (
      <Screen name="claude-oauth" w={w} h={h} back={color.paper} shots={[{ key: "control center", at: 0, ui: <Pages />, view: { to: [0, 0, 1280, 575], pad: 0 } }]}
        camera={[
          { at: O.access - 66, to: [300, 34, 980, 440], pad: 0 }, { at: O.turnOn - 52, to: [300, 128, 980, 440], pad: 0, dur: 28 }, { at: O.dialog - 4, to: "dialog", pad: 60, max: 2, dur: 34 },
          { at: O.ready, to: [300, 70, 800, 359], pad: 0, dur: 54 },
        ]}
        marks={[{ at: U.look, until: U.copy - 40, to: "url", tone: "clay" }]}
        cursor={[
          { at: O.access - 24, to: "cc-access", click: O.access }, { at: O.page - 20, to: "menu-authentication", click: O.page, dur: 24 }, { at: O.turnOn - 22, to: "oauth", click: O.turnOn }, { at: O.save - 21, to: "save", click: O.save },
          { at: O.apply - 30, to: "confirm", click: O.apply, gone: O.apply + 12 }, { at: U.copy - 26, to: "copy", click: U.copy, gone: U.copy + 26 },
        ]} />
    )}</Window>
  );
};

/** The custom connector in Claude. */
const Connector = () => {
  const A = T.add;
  return (
    <Window path={[{ at: 0, box: { ...WIDE, x: 1970 } }, { at: T.url.leave, box: WIDE }, { at: A.leave, box: { ...WIDE, x: -1950 } }]}>{(w, h) => (
      <Screen name="claude-connector" w={w} h={h} size={[1120, 746]} back={color.paper}
        shots={[{ key: "connectors", at: 0, ui: <Browser address="claude.ai/customize/connectors"><ClaudeConnectors address={URL} menu={A.menu} form={A.form} focus={A.focus} paste={A.paste} next={A.next} detected={A.detected} add={A.add} connect={A.connect} /></Browser>, view: { to: [0, 0, 1120, 503], pad: 0 } }]}
        camera={[{ at: A.form, to: [300, 150, 560, 330], pad: 24, max: 2.2 }, { at: A.next + 4, to: [300, 150, 560, 440], pad: 14, max: 2.2 }, { at: A.add + 4, to: "row", pad: 80, max: 1.9 }]}
        cursor={[
          { at: A.menu - 24, to: "add", click: A.menu }, { at: A.form - 20, to: "add-custom", click: A.form, dur: 26 }, { at: A.focus - 21, to: "url", click: A.focus }, { at: A.next - 22, to: "continue", click: A.next },
          { at: A.add - 24, to: "add-connector", click: A.add }, { at: A.connect - 24, to: "connect", click: A.connect, gone: A.connect + 14 },
        ]} />
    )}</Window>
  );
};

/** What a client may ask for beyond Read; the pointer clears it. */
const CLEARED = ["write", "execute", "network"] as const;

const Consent = () => {
  const t = useT(), S = T.scope;
  return <Shell tab="CodeMCP OAuth connection"><ConsentPage theme="light" code={CODE} startedAt="8:11:24 PM" requested={["read", ...CLEARED]} picked={["read", ...CLEARED.filter((s) => t < S.clear[s])]} openedAt={T.code.consent} decidedAt={S.approve} scroll={ramp(t, T.code.leave, T.code.leave + 46, 0, 90, travel)} /><Meanings /></Shell>;
};

/** The sign-in page and VS Code's page side by side, then VS Code's page alone. */
const SignIn = () => {
  const C = T.code, S = T.scope, box = { x: 96, y: 200, w: 1728, h: 840 };
  return (
    <>
      <Window path={[{ at: 0, box: { ...LEFT, x: 1970 } }, { at: T.add.leave, box: LEFT }, { at: C.leave, box: { ...LEFT, x: -1000 } }]}>{(w, h) => (
        <Screen name="claude-wait" w={w} h={h} size={[850, 440]} back="#fff" shots={[{ key: "waiting", at: 0, ui: <Browser address={`${HOST}/authorize`}><SignInWaiting code={CODE} /></Browser> }]} marks={[{ at: C.mark, until: C.leave, to: "wait-code" }]} />
      )}</Window>
      <Window path={[{ at: 0, box: { ...RIGHT, x: 1970 } }, { at: C.consent, box: RIGHT }, { at: C.leave, box }, { at: S.leave, box: { ...box, y: 1130 } }]}>{(w, h) => (
        <Screen name="claude-consent" w={w} h={h} back={color.paper} shots={[{ key: "consent", at: 0, view: { to: "codeBox", pad: 20 }, ui: <Consent /> }]}
          camera={[{ at: C.leave, to: "grant-area", pad: 0, dur: 46 }]}
          marks={[{ at: C.mark, until: C.leave, to: "code" }, { at: S.redirect, until: S.words[0]!, to: "host", tone: "ink", pad: 2 }]}
          cursor={[...CLEARED.map((s) => ({ at: S.clear[s] - 21, to: `${s}Box`, click: S.clear[s], dur: s === "write" ? 34 : 18 })), { at: S.approve - 30, to: "approve", click: S.approve, gone: S.approve + 24 }]} />
      )}</Window>
    </>
  );
};

const ClaudeChat = () => {
  const A = T.ask;
  return (
    <Chat app="Claude" connector={A.toggle + 6} menu={{ open: A.plus, connectors: A.connectors, toggle: A.toggle, close: A.close }} typed={[{ from: A.type, to: A.typed, send: A.send, text: QUESTION }]}
      items={[
        { kind: "user", at: A.send, text: QUESTION }, { kind: "ask", at: A.prompt, detail: "execute · workspace_info", answer: A.allow },
        { kind: "tool", at: A.info, detail: "workspace_info", states: [{ at: A.info, label: "Running", look: "run" }, { at: A.infoOk, label: "Done", look: "ok" }] },
        { kind: "ask", at: A.again, detail: "execute · read_file README.md", answer: A.allowAgain },
        { kind: "tool", at: A.read, detail: "read_file · README.md", states: [{ at: A.read, label: "Running", look: "run" }, { at: A.readOk, label: "Done", look: "ok" }] },
        { kind: "say", at: T.proof.answer, a: "answer", text: ANSWER },
      ]} />
  );
};

const Ask = () => {
  const A = T.ask, P = T.proof, box = { x: 968, y: 160, w: CHAT.w, h: CHAT.h };
  return (
    <Window path={[{ at: 0, box: { ...box, y: 1130 } }, { at: A.from - 8, box }, { at: P.from - 6, box: { ...box, x: 96, y: 232 } }, { at: P.leave, box: { ...box, x: -900, y: 232 } }]}>{(w, h) => (
      <Screen name="claude-chat" w={w} h={h} size={[CHAT.w / CHAT.z, CHAT.h / CHAT.z]} back={color.paper} shots={[{ key: "chat", at: 0, ui: <ClaudeChat /> }]}
        cursor={[
          { at: A.plus - 22, to: "plus", click: A.plus }, { at: A.connectors - 20, to: "m-connectors", click: A.connectors, dur: 16 }, { at: A.toggle - 20, to: "m-codemcp", click: A.toggle, dur: 16, gone: A.close },
          { at: A.allow - 40, to: "provider-allow", click: A.allow }, { at: A.allowAgain - 24, to: "provider-allow", click: A.allowAgain, dur: 22, gone: A.allowAgain + 14 },
        ]} />
    )}</Window>
  );
};

/** The project itself: where both answers come from. */
const Source = () => {
  const P = T.proof, box = { x: 880, y: 232, w: 944, h: 796 };
  return (
    <Window path={[{ at: 0, box: { ...box, x: 1970 } }, { at: P.from - 6, box }, { at: P.leave, box: { ...box, x: 1970 } }]}>{(w, h) => (
      <Screen name="claude-readme" w={w} h={h} back={color.paper} shots={[{ key: "readme", at: 0, ui: <Readme />, view: { to: [54, 34, 540, 455], pad: 0 } }]}
        marks={[{ at: P.name, until: P.leave, to: "side.workspace", tone: "green", pad: 2 }, { at: P.command, until: P.leave, to: "run", tone: "green", pad: 4 }]} />
    )}</Window>
  );
};

/** What the switch does to the outside, beside the instruction. */
const Meaning = () => {
  const t = useT(), O = T.oauth;
  const o = span(t, O.say, T.url.look + 90);
  return o <= 0 ? null : <div style={{ position: "absolute", left: 660, top: 100, whiteSpace: "nowrap", opacity: o, ...type.callout, borderLeft: `5px solid ${color.clay}`, paddingLeft: 24 }}>This opens a temporary public address. Clients still need your approval.</div>;
};

export const Claude = () => {
  const t = useT(), A = T.add;
  return (
    <>
      <ChapterTitle id="claude" />
      <Say id="cl.oauth" x={96} y={92} w={1700} from={T.oauth.enter + 20} />
      <Say id="cl.url" x={96} y={92} w={1100} />
      <Say id="cl.add" x={96} y={92} w={1700} />
      <Say id="cl.code" x={96} y={92} w={1700} />
      <Say id="cl.scope" x={96} y={92} w={1700} />
      <Say id="cl.ask" x={96} y={250} w={680} />
      <Say id="cl.proof" x={96} y={92} w={1700} />
      <Say id="cl.temp" x={96} y={92} w={1700} />
      <Meaning />
      <TurnOn />
      <Connector />
      <SignIn />
      <Compare />
      {t >= T.scope.from && <Ask />}
      {t >= T.ask.from && <Source />}
      <Renewed />
      <Slip text={URL} until={A.paste + 8} path={[
        { at: T.url.lift, box: { x: 560, y: 560, w: 760, h: 60 } }, { at: T.url.lift + 14, box: { x: 1064, y: 30, w: 760, h: 60 } }, { at: A.paste - 48, box: { x: 1064, y: 330, w: 760, h: 60 }, dur: 30 }, { at: A.paste - 26, box: { x: 560, y: 590, w: 760, h: 60 }, dur: 26 },
      ]} />
    </>
  );
};
