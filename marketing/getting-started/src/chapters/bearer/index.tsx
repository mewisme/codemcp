import type { ReactNode } from "react";
import { color, font, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Chat, KeyClient } from "../../surfaces/clients";
import { ControlCenter, LocalMcp, ReviewToken, Scrim, TokenForm, TokenReveal, Tokens } from "../../surfaces/codemcp";
import { ChapterTitle } from "../../ui/Chapter";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Say, type } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { ANSWER, QUESTION } from "../claude/facts";
import { Shell } from "../claude/Shell";
import { GoOn, Hint, Slip } from "../claude/stage";
import { T } from "./plan";

const URL = "http://127.0.0.1:52114/mcp";
const WIDE = { x: 96, y: 262, w: 1728, h: 776 }, CODE = { x: 96, y: 262, w: 1010, h: 680 }, LIST = { ...CODE, w: 1130 }, APP = { x: 1134, y: 262, w: 690, h: 680 }, NARROW = { x: 1254, y: 262, w: 570, h: 680 };

/** One window for the way of the token: Local MCP, the form, the secret. */
const Making = () => {
  const t = useT(), L = T.local, C = T.create, O = T.once;
  if (t < C.from) return <Shell><ControlCenter theme="light"><LocalMcp theme="light" on={t >= L.on + 6} copied={t >= L.copy} /></ControlCenter></Shell>;
  return (
    <Shell tab="Create Bearer token">
      <TokenForm theme="light" name="Local LLM app" routes={["Local"]} scopes={["Read"]}
        dialog={<>
          <Scrim theme="light" at={C.review} until={O.close} />
          <ReviewToken theme="light" scrim={false} name="Local LLM app" at={C.review} until={C.confirm} />
          <TokenReveal theme="light" scrim={false} name="Local LLM app" at={C.secret} until={O.close} copied={t >= O.copy} />
        </>} />
    </Shell>
  );
};

/** The token in its list. */
const Kept = () => {
  const t = useT(), K = T.check;
  return (
    <ControlCenter theme="light">
      <Tokens theme="light" tokens={[{ name: "Local LLM app", scopes: "Read", route: "Local", left: "23 h", status: "active", ...(t >= K.used ? { used: "Last used just now" } : {}) }]} />
    </ControlCenter>
  );
};

/** The form of the kept token: more rights are one edit away. */
const Edited = () => {
  const t = useT(), K = T.check;
  return <TokenForm theme="light" edit name="Local LLM app" routes={["Local"]} scopes={["Read", ...(t >= K.write ? ["Write" as const] : []), ...(t >= K.execute ? ["Execute" as const] : [])]} />;
};

const Owner = () => {
  const t = useT(), L = T.local, C = T.create, O = T.once, K = T.check;
  return (
    <Window path={[{ at: 0, box: { ...WIDE, y: 1130 } }, { at: L.enter, box: WIDE }, { at: O.split, box: CODE }, { at: O.list, box: LIST, dur: 30 }, { at: K.leave, box: { ...LIST, x: -1300 }, dur: 18 }]}>{(w, h) => t < O.list ? (
      <Screen key="bearer-making" name="bearer-making" w={w} h={h} back={color.paper} shots={[{ key: "local and form", at: 0, ui: <Making />, view: { to: [300, 66, 980, 440], pad: 0 } }]}
        camera={[
          { at: C.from + 4, to: [300, 100, 700, 314], pad: 0, dur: 40 }, { at: C.read - 44, to: [580, 100, 700, 314], pad: 0 }, { at: C.press - 58, to: "review", pad: 190, max: 1.9, dur: 34 },
          { at: C.press + 2, to: "dialog", pad: 50, max: 2.2, dur: 34 }, { at: C.secret, to: "dialog", pad: 40, max: 2.1 },
        ]}
        marks={[
          { at: L.on + 20, until: L.copy - 34, to: "local-url", tone: "green", pad: 5 },
          { at: C.name, until: C.expiry, to: "name" }, { at: C.expiry, until: C.local, to: "expiry" }, { at: C.local, until: C.read - 40, to: "conn-local" }, { at: C.read, until: C.press - 54, to: "scope-read" },
        ]}
        cursor={[
          { at: L.on - 26, to: "local-turn-on", click: L.on }, { at: L.copy - 24, to: "local-copy", click: L.copy, gone: L.copy + 14 }, { at: C.press - 20, to: "review", click: C.press }, { at: C.confirm - 30, to: "confirm", click: C.confirm },
          { at: O.copy - 24, to: "copy-secret", click: O.copy, gone: O.copy + 10 }, { at: O.close - 21, to: "confirm", click: O.close, gone: O.close + 14, dur: 26 },
        ]} />
    ) : t < K.edit + 6 ? (
      <Screen key="bearer-list" name="bearer-list" w={w} h={h} size={[780, 700]} back={color.paper} shots={[{ key: "tokens", at: 0, ui: <Kept />, view: { to: [24, 130, 732, 440], pad: 0 } }]}
        cursor={[{ at: K.edit - 24, to: "token1-edit", click: K.edit }]} />
    ) : (
      <Screen key="bearer-edit" name="bearer-edit" w={w} h={h} size={[1000, 700]} back={color.paper} shots={[{ key: "edit", at: 0, ui: <Edited />, view: { to: [0, 0, 1000, 602], pad: 0 } }]}
        camera={[{ at: K.edit + 26, to: [440, 58, 560, 337], pad: 0, dur: 36 }]}
        marks={[{ at: K.write + 6, until: K.leave, to: "scope-write" }, { at: K.execute + 6, until: K.leave, to: "scope-execute" }]}
        cursor={[{ at: K.write - 21, to: "scope-write", click: K.write, dur: 26 }, { at: K.execute - 20, to: "scope-execute", click: K.execute, dur: 16, gone: K.execute + 14 }]} />
    )}</Window>
  );
};

/** The other app: first its key field, then its chat. */
const App = () => {
  const t = useT(), O = T.once, K = T.check;
  return (
    <Window path={[{ at: 0, box: { ...APP, x: 1970 } }, { at: O.split + 10, box: APP }, { at: O.list, box: NARROW, dur: 30 }, { at: K.leave, box: { ...NARROW, x: 1970 }, dur: 18 }]}>{(w, h) => t < O.list ? (
      <Screen key="bearer-app" name="bearer-app" w={w} h={h} size={[APP.w / 1.42, APP.h / 1.42]} back={color.paper} shots={[{ key: "settings", at: 0, ui: <KeyClient server={t >= O.url ? URL : ""} focus={O.focus} paste={O.paste} save={O.save} /> }]}
        cursor={[{ at: O.focus - 22, to: "key", click: O.focus, dur: 26 }, { at: O.save - 22, to: "save", click: O.save, gone: O.save + 10 }]} />
    ) : (
      <Screen key="bearer-chat" name="bearer-chat" w={w} h={h} size={[NARROW.w / 1.36, NARROW.h / 1.36]} back={color.paper} shots={[{ key: "chat", at: 0, ui: (
        <Chat app="Local LLM app" connector={0} items={[
          { kind: "user", at: K.ask, text: QUESTION }, { kind: "tool", at: K.tool, detail: "read_file · README.md", states: [{ at: K.tool, label: "Running", look: "run" }, { at: K.toolOk, label: "Done", look: "ok" }] }, { kind: "say", at: K.answer, text: ANSWER },
        ]} />
      ) }]} />
    )}</Window>
  );
};

/** A word beside the instruction, above the window. */
const Side = ({ from, to, icon, children }: { from: number; to: number; icon: string; children: ReactNode }) => {
  const t = useT(), o = span(t, from, to);
  return o <= 0 ? null : <div style={{ position: "absolute", left: 1210, top: 104, width: 614, opacity: o, display: "flex", gap: 18, ...type.callout }}><Icon name={icon} size={36} color={color.clay} /><span>{children}</span></div>;
};

export const Bearer = () => {
  const L = T.local, C = T.create, O = T.once, K = T.check;
  return (
    <>
      <ChapterTitle id="bearer" />
      <Say id="br.local" x={96} y={92} w={1728} from={L.enter + 24} />
      <Say id="br.create" x={96} y={92} w={1100} />
      <Say id="br.once" x={96} y={92} w={1728} />
      <Say id="br.check" x={96} y={92} w={1728} />
      <Side from={L.enter + 10} to={L.lift + 2} icon="chip">The model runs on your computer. It must support tools.</Side>
      <Side from={C.from + 10} to={C.read - 10} icon="key">CodeMCP's own token. Not your OpenAI or Cloudflare key.</Side>
      <Side from={C.read} to={C.press + 90} icon="eye">Read is enough to start. It expires by itself.</Side>
      <Hint x={1290} y={92} w={534} icon="refresh" from={O.url + 20} to={O.list + 60}>Closed VS Code? Copy the new URL. The token stays.</Hint>
      <Hint x={1134} y={962} w={690} icon="json" from={O.paste} to={O.list + 70}>In a JSON file:<br /><span style={{ fontFamily: font.mono, fontSize: 24, letterSpacing: "-0.03em", whiteSpace: "nowrap" }}>"Authorization": "Bearer &lt;token&gt;"</span></Hint>
      <Owner />
      <App />
      <GoOn x={96} y={964} from={K.goOn} to={K.to} />
      <Slip text={URL} until={O.url + 8} path={[{ at: L.lift, box: { x: 560, y: 560, w: 500, h: 56 } }, { at: L.lift + 14, box: { x: 1324, y: 30, w: 500, h: 56 } }, { at: O.url - 34, box: { x: 1220, y: 462, w: 500, h: 56 }, dur: 34 }]} />
      <Slip text="cmcp_…" icon="key" until={O.paste + 8} path={[{ at: O.copy + 4, box: { x: 760, y: 660, w: 190, h: 56 } }, { at: O.copy + 16, box: { x: 1384, y: 575, w: 190, h: 56 }, dur: 50 }]} />
    </>
  );
};
