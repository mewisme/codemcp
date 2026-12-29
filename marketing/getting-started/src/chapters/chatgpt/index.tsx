import type { ReactNode } from "react";
import { color, font, ramp, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { beat, chapter, clock } from "../../lib/timeline";
import { Browser, Chat, ChatGptPlugins, OpenAiKeys, OpenAiTunnels } from "../../surfaces/clients";
import { AskDialog, ControlCenter, OpenAiTunnel, Scrim } from "../../surfaces/codemcp";
import { ChapterTitle } from "../../ui/Chapter";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Say, type } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { ANSWER, QUESTION } from "../claude/facts";
import { Shell } from "../claude/Shell";
import { GoOn, Slip } from "../claude/stage";
import { T } from "./plan";

const TUNNEL = "tunnel_example_7f3a", KEY = "sk-example-not-a-real-key";
const WIDE = { x: 96, y: 262, w: 1728, h: 776 };
/** The page in use takes two thirds of the width. */
const BIG = { x: 96, y: 262, w: 1140, h: 640 }, BIG2 = { ...BIG, x: 684 }, SMALL = { ...BIG, w: 560 };
const CHAT = { w: 900, h: 860, z: 1.5 };

const Number = ({ n, x, from, to, children }: { n: number; x: number; from: number; to: number; children: ReactNode }) => {
  const t = useT(), o = span(t, from, to);
  return o <= 0 ? null : <div style={{ position: "absolute", left: x, top: 926, width: 1100, display: "flex", gap: 18, opacity: o, ...type.callout }}><span style={{ width: 46, height: 46, flex: "none", borderRadius: 23, display: "grid", placeItems: "center", background: color.clayFill, color: "#fff" }}>{n}</span><span style={{ paddingTop: 5 }}>{children}</span></div>;
};

/** Where the entry stands, for either way; below it the fork for those who come with a Cloudflare address. */
const Entry = () => {
  const P = T.plan, box = { x: 96, y: 262, w: 1728, h: 590 };
  return (
    <>
      <Aside y={890} from={P.fork} to={P.leave + 14} w={1500} strong="Using Cloudflare?">Copy your URL at {clock(chapter("claude").from)}, then add it as at {clock(beat("gpt.add").from)}.</Aside>
      <Window path={[{ at: 0, box: { ...box, x: 1970 } }, { at: P.enter, box }, { at: P.leave, box: { ...box, x: -1950 } }]}>{(w, h) => (
        <Screen name="gpt-plan" w={w} h={h} size={[1120, 806]} back="#fff" shots={[{ key: "entry", at: 0, view: { to: [0, 0, 1120, 382], pad: 0 }, ui: <Browser address="chatgpt.com/plugins"><ChatGptPlugins tunnel={TUNNEL} menu={P.plus} /></Browser> }]}
          camera={[{ at: P.plus + 10, to: [440, 46, 680, 232], pad: 0 }]}
          marks={[{ at: P.look, until: P.leave, to: "add-server" }]} cursor={[{ at: P.plus - 26, to: "plus", click: P.plus, gone: P.plus + 14 }]} />
      )}</Window>
    </>
  );
};

/** Two pages of the OpenAI Platform next to each other: the tunnel, then the key for it. */
const Platform = () => {
  const P = T.platform;
  return (
    <>
      <Window path={[{ at: 0, box: { ...BIG, x: 1970 } }, { at: T.plan.leave, box: BIG }, { at: P.keys, box: SMALL }, { at: P.leave, box: { ...SMALL, x: -1160 } }]}>{(w, h) => (
        <Screen name="gpt-tunnels" w={w} h={h} size={[1120, 738]} back="#fff" shots={[{ key: "tunnels", at: 0, view: { to: [250, 20, 620, 348], pad: 0 }, ui: <OpenAiTunnels tunnel={TUNNEL} made={P.made} copied={P.copyId} /> }]}
          cursor={[{ at: P.made - 22, to: "create-tunnel", click: P.made }, { at: P.copyId - 24, to: "copy-id", click: P.copyId, gone: P.copyId + 16 }]} />
      )}</Window>
      <Window path={[{ at: 0, box: { ...BIG2, x: 1970 } }, { at: P.keys, box: BIG2 }, { at: P.leave, box: { ...BIG2, x: -1300 } }]}>{(w, h) => (
        <Screen name="gpt-keys" w={w} h={h} size={[1120, 738]} back="#fff" shots={[{ key: "keys", at: 0, view: { to: [250, 20, 860, 566], pad: 0 }, ui: <OpenAiKeys secret={KEY} form={P.form} restricted={P.restricted} rights={P.rights} create={P.create} copied={P.copyKey} /> }]}
          camera={[{ at: P.form, to: [290, 110, 580, 420], pad: 22 }, { at: P.create + 4, to: [290, 80, 580, 300], pad: 22 }]}
          cursor={[
            { at: P.form - 22, to: "new-key", click: P.form }, { at: P.restricted - 21, to: "restricted", click: P.restricted }, { at: P.rights - 21, to: "tunnels", click: P.rights, dur: 26 }, { at: P.create - 22, to: "create-key", click: P.create },
            { at: P.copyKey - 24, to: "copy-key", click: P.copyKey, gone: P.copyKey + 14 },
          ]} />
      )}</Window>
      <Number n={1} x={96} from={T.plan.leave + 40} to={P.keys + 10}>Link the tunnel to your ChatGPT workspace.</Number>
      <Number n={2} x={684} from={P.keys + 40} to={P.leave}>Give the key only Tunnels: Read and Use.</Number>
    </>
  );
};

const OpenAiPage = () => {
  const t = useT(), C = T.codemcp;
  return (
    <Shell>
      <ControlCenter theme="light" dialog={<>
        <Scrim theme="light" at={C.setup + 4} until={C.keyOk} />
        <AskDialog theme="light" scrim={false} at={C.setup + 4} until={C.idOk} ask="tunnel-id" typed={t >= C.id ? TUNNEL : ""} />
        <AskDialog theme="light" scrim={false} at={C.keyDialog} until={C.keyOk} ask="tunnel-key" typed={t >= C.key ? KEY : ""} />
      </>}>
        <OpenAiTunnel theme="light" state={t >= C.connected ? "connected" : t >= C.keyOk ? "connecting" : "none"} />
      </ControlCenter>
    </Shell>
  );
};

const InCodeMcp = () => {
  const C = T.codemcp;
  return (
    <Window path={[{ at: 0, box: { ...WIDE, x: 1970 } }, { at: T.platform.leave, box: WIDE }, { at: C.leave, box: { ...WIDE, x: -1950 } }]}>{(w, h) => (
      <Screen name="gpt-codemcp" w={w} h={h} back={color.paper} shots={[{ key: "openai", at: 0, ui: <OpenAiPage /> }]}
        camera={[{ at: C.setup - 66, to: [300, 200, 980, 440], pad: 0 }, { at: C.setup + 6, to: "dialog", pad: 80, max: 2.1 }, { at: C.keyOk + 6, to: [302, 90, 978, 439], pad: 0 }]}
        marks={[{ at: C.connected + 14, until: C.leave, to: "openai-state", tone: "green", pad: 4 }]}
        cursor={[{ at: C.setup - 22, to: "setup", click: C.setup }, { at: C.idOk - 24, to: "confirm", click: C.idOk }, { at: C.keyOk - 30, to: "confirm", click: C.keyOk, gone: C.keyOk + 14 }]} />
    )}</Window>
  );
};

/** The plugin that uses the tunnel. */
const Plugin = () => {
  const A = T.add, box = { x: 720, y: 190, w: 1104, h: 795 };
  return (
    <Window path={[{ at: 0, box: { ...box, x: 1970 } }, { at: T.codemcp.leave, box }, { at: A.leave, box: { ...box, x: -1300 } }]}>{(w, h) => (
      <Screen name="gpt-plugin" w={w} h={h} size={[1120, 806]} back="#fff"
        shots={[{ key: "plugins", at: 0, ui: <Browser address="chatgpt.com/plugins"><ChatGptPlugins tunnel={TUNNEL} menu={A.menu} form={A.form} useTunnel={A.tunnel} list={A.list} choose={A.choose} accept={A.accept} create={A.create} install={A.install} /></Browser>, view: { to: [236, 20, 880, 634], pad: 0 } }]}
        camera={[{ at: A.form, to: [300, 74, 568, 416], pad: 6 }, { at: A.choose + 14, to: [300, 316, 568, 416], pad: 6 }, { at: A.create + 4, to: [236, 20, 880, 634], pad: 0 }, { at: A.newChat - 36, to: [0, 20, 880, 634], pad: 0, dur: 30 }]}
        cursor={[
          { at: A.menu - 22, to: "plus", click: A.menu }, { at: A.form - 20, to: "add-server", click: A.form, dur: 20 }, { at: A.tunnel - 21, to: "tunnel", click: A.tunnel }, { at: A.list - 20, to: "choose", click: A.list, dur: 22 },
          { at: A.choose - 20, to: "tunnel-row", click: A.choose, dur: 20 }, { at: A.accept - 24, to: "risk", click: A.accept }, { at: A.create - 22, to: "create", click: A.create }, { at: A.install - 16, to: "install", click: A.install, dur: 20 },
          { at: A.newChat - 20, to: "new-chat", click: A.newChat, gone: A.newChat + 14 },
        ]} />
    )}</Window>
  );
};

const FirstChat = () => {
  const A = T.ask, box = { x: 924, y: 130, w: CHAT.w, h: CHAT.h };
  return (
    <Window path={[{ at: 0, box: { ...box, x: 1970 } }, { at: T.add.leave, box }, { at: A.leave, box: { ...box, y: 1130 } }]}>{(w, h) => (
      <Screen name="gpt-chat" w={w} h={h} size={[CHAT.w / CHAT.z, CHAT.h / CHAT.z]} back="#fff" shots={[{ key: "chat", at: 0, ui: (
        <Chat app="ChatGPT" connector={A.type + 20} typed={[{ from: A.type, to: A.typed, send: A.send, text: `@CodeMCP ${QUESTION}` }]} items={[
          { kind: "user", at: A.send, text: `@CodeMCP ${QUESTION}` }, { kind: "tool", at: A.info, detail: "workspace_info", states: [{ at: A.info, label: "Running", look: "run" }, { at: A.infoOk, label: "Done", look: "ok" }] },
          { kind: "tool", at: A.read, detail: "read_file · README.md", states: [{ at: A.read, label: "Running", look: "run" }, { at: A.readOk, label: "Done", look: "ok" }] }, { kind: "say", at: A.answer, text: ANSWER },
        ]} />
      ) }]} />
    )}</Window>
  );
};

/** Words of the stage beside a window. */
const Aside = ({ y, w = 600, from, to, strong, children }: { y: number; w?: number; from: number; to: number; strong?: string; children: ReactNode }) => {
  const t = useT(), o = span(t, from, to, 16);
  return o <= 0 ? null : <div style={{ position: "absolute", left: 96, top: y + (1 - o) * 10, width: w, opacity: o, borderLeft: `5px solid ${color.clay}`, paddingLeft: 26, ...type.note, color: color.ink }}>{strong && <div style={{ font: `650 38px/48px ${font.ui}`, marginBottom: 8 }}>{strong}</div>}{children}</div>;
};

/** Which of the two ways the next steps belong to. */
const Route = () => {
  const t = useT(), o = span(t, T.platform.from, T.add.from);
  return o <= 0 ? null : <div style={{ position: "absolute", left: 96, top: 980, height: 52, boxSizing: "border-box", display: "flex", alignItems: "center", gap: 11, padding: "0 22px 2px 17px", borderRadius: 26, background: color.paper, boxShadow: `inset 0 0 0 2.5px ${color.ink}`, opacity: o, color: color.ink, font: `620 28px/48px ${font.ui}` }}><Icon name="git-branch" size={27} />OpenAI tunnel</div>;
};

export const Chatgpt = () => {
  const t = useT();
  return (
    <>
      <ChapterTitle id="chatgpt" />
      <Say id="gpt.plan" x={96} y={92} w={1728} from={T.plan.enter + 28} />
      <Say id="gpt.platform" x={96} y={92} w={1700} />
      <Say id="gpt.codemcp" x={96} y={92} w={1700} />
      <Say id="gpt.add" x={96} y={130} w={600} />
      <Say id="gpt.ask" x={96} y={130} w={760} />
      {t < T.platform.from + 60 && <Entry />}
      <Route />
      {t < T.codemcp.from + 60 && t >= T.plan.enter && <Platform />}
      {t >= T.platform.from && <InCodeMcp />}
      {t >= T.codemcp.from && <Plugin />}
      {t >= T.add.from && <FirstChat />}
      <Aside y={470} from={T.add.menu - 20} to={T.add.leave} strong="Server URL works too.">Use your MCP URL from {clock(chapter("claude").from)}, with OAuth. Own domain: {clock(chapter("cloudflare").from)}.</Aside>
      <Aside y={740} from={T.add.auth} to={T.add.leave} strong="Asked about authentication?">This tunnel does not need CodeMCP's OAuth.</Aside>
      <Aside y={360} from={T.ask.noPage} to={T.ask.leave + 14} strong="OpenAI tunnel: no consent page.">
        <span style={{ opacity: ramp(t, T.ask.mode, T.ask.mode + 18) }}>The permission mode decides: stay on <b style={{ fontWeight: 660 }}>Ask for Approval</b>.</span>
      </Aside>
      <GoOn x={96} y={700} from={T.ask.goOn} to={T.ask.to} />
      <div style={{ position: "absolute", left: 122, top: 796, opacity: span(t, T.ask.goOn + 8, T.ask.to), ...type.note }}>OpenAI tunnel: skip the reconnect.</div>
      <Slip text={TUNNEL} until={T.codemcp.id + 8} path={[{ at: T.platform.copyId + 4, box: { x: 330, y: 560, w: 400, h: 56 } }, { at: T.platform.copyId + 14, box: { x: 1424, y: 330, w: 400, h: 56 }, dur: 34 }, { at: T.platform.copyId + 42, box: { x: 1424, y: 30, w: 400, h: 56 }, dur: 30 }, { at: T.platform.copyId + 74, box: { x: 1190, y: 30, w: 400, h: 56 }, dur: 30 }, { at: T.codemcp.id - 46, box: { x: 1190, y: 330, w: 400, h: 56 }, dur: 28 }, { at: T.codemcp.id - 24, box: { x: 760, y: 640, w: 400, h: 56 }, dur: 24 }]} />
      <Slip text="API key" icon="key" until={T.codemcp.key + 8} path={[{ at: T.platform.copyKey + 4, box: { x: 1300, y: 640, w: 210, h: 56 } }, { at: T.platform.copyKey + 14, box: { x: 1614, y: 30, w: 210, h: 56 }, dur: 30 }, { at: T.codemcp.key - 30, box: { x: 855, y: 640, w: 210, h: 56 }, dur: 30 }]} />
    </>
  );
};
