import { color, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { chapter, clock } from "../../lib/timeline";
import { Browser, Chat, McpClient, SignInWaiting } from "../../surfaces/clients";
import { ConsentPage } from "../../surfaces/decision";
import { ChapterTitle } from "../../ui/Chapter";
import { Screen } from "../../ui/Screen";
import { Say } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { ANSWER, HOST, QUESTION, URL } from "../claude/facts";
import { Shell } from "../claude/Shell";
import { GoOn, Hint } from "../claude/stage";
import { T } from "./plan";

const NAME = "Your MCP client", CODE = "K8TW-4HRD";
const WIDE = { x: 96, y: 262, w: 1728, h: 680 }, LEFT = { ...WIDE, w: 660 }, RIGHT = { x: 784, y: 262, w: 1040, h: 680 };

/** The client: its settings, the page it opens to sign in, and its chat. */
const Client = () => {
  const t = useT(), A = T.add, K = T.ask;
  return (
    <Window path={[{ at: 0, box: { ...WIDE, y: 1130 } }, { at: A.enter, box: WIDE }, { at: A.signIn, box: LEFT }, { at: K.leave, box: { ...LEFT, x: -760 }, dur: 18 }]}>{(w, h) => t < A.signIn + 34 ? (
      <Screen key="other-settings" name="other-settings" w={w} h={h} size={[1120, 640]} back={color.paper}
        shots={[{ key: "servers", at: 0, view: { to: [0, 0, 1120, 441], pad: 0 }, ui: <McpClient address={URL} form={A.form} name={A.name} url={A.url} oauth={A.oauth} connect={A.connect} /> }]}
        camera={[{ at: A.form, to: [280, 60, 600, 434], pad: 12 }, { at: A.connect + 2, to: [0, 0, 1120, 441], pad: 0, dur: 30 }]}
        cursor={[
          { at: A.form - 24, to: "add-server", click: A.form }, { at: A.name - 20, to: "name", click: A.name, dur: 26 }, { at: A.url - 22, to: "url", click: A.url }, { at: A.oauth - 22, to: "oauth", click: A.oauth },
          { at: A.connect - 22, to: "connect", click: A.connect, gone: A.connect + 14 },
        ]} />
    ) : t < K.chat ? (
      <Screen key="other-sign-in" name="other-sign-in" w={w} h={h} size={[660, 680]} back="#fff" shots={[{ key: "waiting", at: 0, ui: <Browser address={`${HOST}/authorize`}><SignInWaiting code={CODE} /></Browser> }]}
        marks={[{ at: A.codes, until: K.scroll + 40, to: "wait-code", tone: "green" }]} />
    ) : (
      <Screen key="other-chat" name="other-chat" w={w} h={h} size={[LEFT.w / 1.4, LEFT.h / 1.4]} back={color.paper} shots={[{ key: "chat", at: 0, ui: (
        <Chat app={NAME} connector={0} items={[
          { kind: "note", at: K.chat - 30, icon: "pass", text: "Connected. Tools: search, execute" }, { kind: "user", at: K.send, text: QUESTION },
          { kind: "tool", at: K.tool, detail: "read_file · README.md", states: [{ at: K.tool, label: "Running", look: "run" }, { at: K.toolOk, label: "Done", look: "ok" }] }, { kind: "say", at: K.answer, text: ANSWER, speed: 1.6 },
        ]} />
      ) }]} />
    )}</Window>
  );
};

const Consent = () => {
  const t = useT(), K = T.ask;
  return <Shell side={false} tab="CodeMCP OAuth connection"><ConsentPage theme="light" client={NAME} code={CODE} redirect="https://client.example.com/callback" startedAt="8:34:10 PM" picked={["read"]} openedAt={T.add.signIn} decidedAt={K.approve} scroll={ramp(t, K.scroll, K.scroll + 40, 0, 300, travel)} /></Shell>;
};

export const Other = () => {
  const A = T.add, K = T.ask;
  return (
    <>
      <ChapterTitle id="other" />
      <Say id="oth.add" x={96} y={92} w={1728} from={A.enter + 24} />
      <Say id="oth.ask" x={96} y={92} w={1728} />
      <Client />
      <Window path={[{ at: 0, box: { ...RIGHT, x: 1970 } }, { at: A.signIn, box: RIGHT }, { at: K.leave, box: { ...RIGHT, x: 1970 }, dur: 18 }]}>{(w, h) => (
        <Screen name="other-consent" w={w} h={h} size={[840, 610]} back={color.paper} shots={[{ key: "consent", at: 0, view: { to: [48, 69, 792, 517], pad: 0 }, ui: <Consent /> }]}
          marks={[{ at: A.codes, until: K.scroll, to: "code", tone: "green" }]} cursor={[{ at: K.approve - 26, to: "approve", click: K.approve, gone: K.approve + 20 }]} />
      )}</Window>
      <Hint x={96} y={972} from={A.enter + 40} to={A.codes - 10}>No URL yet? Turn on OAuth and copy it: {clock(chapter("claude").from)}. Own domain: {clock(chapter("cloudflare").from)}.</Hint>
      <GoOn x={96} y={964} from={K.goOn} to={K.to} />
    </>
  );
};
