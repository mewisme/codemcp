import type { ReactNode } from "react";
import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { at, chapter, clock } from "../../lib/timeline";
import { Chat, CloudflareRoute } from "../../surfaces/clients";
import { AskDialog, CloudflareNamed, CloudflareQuick, ControlCenter, EnableNamedDialog, NamedForm, ReviewNamed, SERVICE_URL, StartQuickDialog } from "../../surfaces/codemcp";
import { ChapterTitle } from "../../ui/Chapter";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Signal, way } from "../../ui/Signal";
import { Callout, Say } from "../../ui/Type";
import { Window, type Box } from "../../ui/Window";
import { GoOn, Slip } from "../claude/stage";
import { TOKEN, Tunnel } from "./Tunnel";
import { T } from "./plan";

const HOST = "mcp.example.com", BEARER = "soft-lake-demo.trycloudflare.com", OAUTH = "calm-river-demo.trycloudflare.com";
/** The CodeMCP page without the rest of VS Code around it, laid out narrow so that it can be shown large. */
const PAGE: [number, number] = [820, 676];
const left = (b: Box): Box => ({ ...b, x: -b.w - 80 }), right = (b: Box): Box => ({ ...b, x: 2000 });

/** One call through the Bearer address and what became of it. */
const Outcome = ({ x, from, icon, call, result, good }: { x: number; from: number; icon: string; call: string; result: string; good: boolean }) => {
  const t = useT(), p = ramp(t, from, from + 20), out = ramp(t, T.quickOut, T.quickOut + 30, 0, 1, travel);
  const tone = good ? color.green : color.clay;
  return p <= 0 ? null : (
    <div style={{ position: "absolute", left: x - out * 1900, top: 838 + (1 - p) * 24, width: 852, height: 108, boxSizing: "border-box", padding: "0 28px", display: "flex", alignItems: "center", gap: 20, borderRadius: 14, background: color.paper, boxShadow: `inset 0 0 0 1.5px ${color.line}`, opacity: p }}>
      <Icon name={icon} size={36} color={color.ink} />
      <div style={{ flex: 1 }}><div style={{ font: `620 32px/40px ${font.ui}`, color: color.ink }}>{call}</div><div style={{ font: `560 28px/36px ${font.ui}`, color: tone, opacity: ramp(t, from + 26, from + 40) }}>{result}</div></div>
      <span style={{ display: "grid", transform: `scale(${ramp(t, from + 26, from + 42)})` }}><Icon name={good ? "pass-filled" : "shield"} size={42} color={tone} /></span>
    </div>
  );
};

/** The interfaces read the clock themselves: the Screen measures them at other moments than the one on screen. */
const QuickPage = () => (
  <ControlCenter theme="light" dialog={<StartQuickDialog theme="light" at={T.start + 5} until={T.startOk + 4} />}><CloudflareQuick theme="light" running={useT() >= T.startOk + 8} address={BEARER} /></ControlCenter>
);

const Quick = () => {
  const t = useT(), box = { x: 96, y: 238, w: 1728, h: 574 };
  if (t < T.quickIn || t > T.quickOut + 60) return null;
  return (
    <>
      <Window path={[{ at: 0, box: right(box) }, { at: T.quickIn, box, dur: 42 }, { at: T.quickOut, box: left(box), dur: 30 }]}>{(w, h) => (
        <Screen name="cf-quick" w={w} h={h} size={PAGE} back={color.paper}
          shots={[{ key: "quick", at: 0, view: { to: [0, 156, 820, 272], pad: 0 }, ui: <QuickPage /> }]}
          camera={[{ at: T.start, to: "dialog", max: 1, dur: 30 }, { at: T.startOk + 6, to: "quick-auth", max: 1 }]}
          marks={[{ at: T.start + 34, until: T.startOk - 6, to: "line2" }, { at: T.limit + 12, until: T.quickOut, to: "quick-auth", pad: 2 }]}
          cursor={[{ at: T.start - 22, to: "quick-start", click: T.start, gone: T.start + 6, dur: 26 }, { at: T.startOk - 26, to: "confirm", click: T.startOk, gone: T.startOk + 8 }]}
        />
      )}</Window>
      <Outcome x={96} from={T.read} icon="file" call="Read src/filter.js" result="Works: the token has Read" good />
      <Outcome x={972} from={T.edit} icon="edit" call="Edit src/filter.js" result="Needs Write, and your mode still applies" good={false} />
      <Callout x={100} y={972} from={T.start + 10} to={T.quickOut + 6}><Line icon="key" text={`Every request needs a Bearer token. Make one at ${clock(chapter("bearer").from)} and tick Quick Tunnel.`} /></Callout>
    </>
  );
};

const LEFT_WAY = way([[508, 640], [508, 800], [960, 800], [960, 884]]), RIGHT_WAY = way([[1412, 640], [1412, 800], [960, 800], [960, 884]]);

const Address = ({ x, from, name, host, who, icon, children }: { x: number; from: number; name: string; host: string; who: string; icon: string; children: ReactNode }) => {
  const t = useT(), p = ramp(t, from, from + 36), out = ramp(t, T.twoOut, T.twoOut + 16, 0, 1, travel);
  return (
    <div style={{ position: "absolute", left: x + (1 - p) * (x < 500 ? -960 : 960), top: 276 + out * 860, width: 824, height: 364, boxSizing: "border-box", padding: "34px 40px", borderRadius: 18, background: color.paper, boxShadow: `0 0 0 1px ${color.line}, 0 30px 60px -36px rgb(80 56 36 / 0.5)`, }}>
      <div style={{ font: `620 40px/50px ${font.title}`, letterSpacing: "-0.02em", color: color.ink }}>{name}</div>
      <div style={{ marginTop: 6, font: `500 28px/38px ${font.mono}`, color: color.soft }}>{host}</div>
      <div style={{ marginTop: 30, display: "flex", alignItems: "center", gap: 16, font: `540 32px/42px ${font.ui}`, color: color.ink }}><Icon name={icon} size={34} color={color.soft} />{who}</div>
      <div style={{ marginTop: 22, display: "flex", gap: 14 }}>{children}</div>
    </div>
  );
};
const Can = ({ from, icon, text, tone }: { from: number; icon: string; text: string; tone: string }) => {
  const t = useT(), p = ramp(t, from, from + 20);
  return <span style={{ display: "flex", alignItems: "center", gap: 11, height: 58, padding: "0 22px 2px 17px", borderRadius: 29, font: `620 30px/56px ${font.ui}`, color: tone, boxShadow: `inset 0 0 0 2px ${tone}`, opacity: p, transform: `translateY(${(1 - p) * 10}px)`, whiteSpace: "nowrap" }}><Icon name={icon} size={30} />{text}</span>;
};

/** The ordinary Quick Tunnel beside the address OAuth opened: two doors to the same project. */
const Two = () => {
  const t = useT();
  if (t < T.bearer || t > T.twoOut + 20) return null;
  const p = ramp(t, T.bearer + 20, T.bearer + 44), out = ramp(t, T.twoOut, T.twoOut + 16, 0, 1, travel);
  return (
    <>
      <Signal way={LEFT_WAY} line={{ at: T.bearer + 24 }} moves={[{ at: T.bearer + 60, dur: 60, to: 1, tone: "green" }]} gone={T.twoOut} />
      <Signal way={RIGHT_WAY} line={{ at: T.oauth + 24 }} moves={[{ at: T.oauth + 60, dur: 60, to: 1, tone: "green" }]} gone={T.twoOut} />
      <Address x={96} from={T.bearer} name="Cloudflare Quick" host={BEARER} icon="key" who="A Bearer token you made">
        <Can from={T.bearer + 34} icon="check" text="Read" tone={color.green} /><Can from={T.bearer + 48} icon="edit" text="More, if you tick it" tone={color.green} />
      </Address>
      <Address x={1000} from={T.oauth} name="OAuth Quick session" host={OAUTH} icon="account" who="A sign-in you approved">
        <Can from={T.oauth + 34} icon="check" text="Read" tone={color.green} /><Can from={T.oauthEdit} icon="edit" text="More, if you grant it" tone={color.green} />
      </Address>
      <div style={{ position: "absolute", left: 960, top: 884 + out * 300, transform: "translateX(-50%)", display: "flex", alignItems: "center", gap: 18, height: 104, padding: "0 44px", borderRadius: 18, background: color.dark, color: "#ECEBE6", font: `620 38px/50px ${font.title}`, opacity: p }}><Icon name="folder-active" size={42} />task-board</div>
    </>
  );
};

const TokenPage = () => {
  const t = useT();
  return (
    <ControlCenter theme="light" dialog={<AskDialog theme="light" ask="named-token" at={T.token + 5} until={T.tokenOk + 4} typed={t >= T.paste ? TOKEN : ""} />}>
      <CloudflareNamed theme="light" token={t >= T.tokenOk + 6} on={false} route={false} />
    </ControlCenter>
  );
};
const FormPage = () => {
  const t = useT(), typed = HOST.slice(0, Math.round(ramp(t, T.host, T.hostEnd, 0, HOST.length, (x) => x)));
  return (
    <NamedForm theme="light" token hostname={typed} focus={t >= T.host - 20 && t < T.who} who={t >= T.whoOauth + 4 ? "oauth" : "access"} menu={t >= T.who + 3 && t < T.whoOauth + 4}
      dialog={<ReviewNamed theme="light" at={T.review + 5} until={T.apply + 4} />} />
  );
};

/** The token, the hostname and OAuth, on CodeMCP's side. */
const Named = () => {
  const t = useT(), box = { x: 96, y: 238, w: 1728, h: 650 };
  if (t < T.namedIn || t > T.dashIn + 60) return null;
  return (
    <>
      <Window path={[{ at: 0, box: right(box) }, { at: T.namedIn, box, dur: 42 }, { at: T.namedOut, box: left(box), dur: 34 }]}>{(w, h) => (
        <Screen name="cf-named" fade={1} w={w} h={h} size={PAGE} back={color.paper}
          shots={[
            { key: "page", at: 0, view: { to: [0, 0, 820, 308], pad: 0 }, ui: <TokenPage /> }, { key: "form", at: T.editForm + 6, view: { to: [0, 0, 820, 308], pad: 0 }, ui: <FormPage /> },
            { key: "saved", at: T.apply + 12, view: { to: "named-config", max: 1 }, ui: <ControlCenter theme="light"><CloudflareNamed theme="light" token hostname={HOST} on={false} route={false} /></ControlCenter> },
          ]}
          camera={[
            { at: T.token, to: "dialog", max: 1, dur: 30 }, { at: T.tokenOk + 6, to: "named-config", max: 1, dur: 34 },
            { at: T.hostEnd - 8, to: "who", max: 1, dur: 33 }, { at: T.whoOauth + 6, to: "review", max: 1, dur: 24 }, { at: T.review, to: "dialog", max: 1, dur: 30 },
          ]}
          cursor={[
            { at: T.token - 26, to: "set-token", click: T.token, gone: T.token + 6 }, { at: T.tokenOk - 26, to: "confirm", click: T.tokenOk, gone: T.tokenOk + 6 },
            { at: T.editForm - 20, to: "edit", click: T.editForm, gone: T.editForm + 4, dur: 24 }, { at: T.who - 20, to: "who", click: T.who, dur: 24 }, { at: T.whoOauth - 20, to: "who-oauth", click: T.whoOauth, dur: 20, gone: T.whoOauth + 4 },
            { at: T.review - 20, to: "review", click: T.review, gone: T.review + 6, dur: 24 }, { at: T.apply - 28, to: "confirm", click: T.apply, gone: T.apply + 4 },
          ]}
        />
      )}</Window>
      <Callout x={100} y={912} from={T.first} to={T.namedOut}><Line icon="shield" text={`First turn on OAuth, as at ${clock(at("cl.oauth"))}. Then Access → Connections → Cloudflare Named.`} /></Callout>
      <Callout x={100} y={972} from={T.host} to={T.namedOut}><Line icon="globe" text="The hostname is a name in your own domain." /></Callout>
    </>
  );
};
const Line = ({ icon, text }: { icon: string; text: string }) => <span style={{ display: "flex", alignItems: "center", gap: 14, fontWeight: 560 }}><Icon name={icon} size={30} color={color.clay} />{text}</span>;

const HOST_WAY = way([[560, 420], [640, 420], [640, 448], [696, 448]], 14), SERVICE_WAY = way([[560, 660], [640, 660], [640, 790], [696, 790]], 40);

const Value = ({ y, from, label, value }: { y: number; from: number; label: string; value: string }) => {
  const t = useT(), p = ramp(t, from, from + 34), out = ramp(t, T.dashOut, T.dashOut + 34, 0, 1, travel);
  return (
    <div style={{ position: "absolute", left: 96 - (1 - p) * 640 - out * 700, top: y, width: 464, height: 128, boxSizing: "border-box", padding: "20px 26px", borderRadius: 14, background: color.paper, boxShadow: `0 0 0 1px ${color.line}, 0 24px 46px -32px rgb(80 56 36 / 0.5)`, whiteSpace: "nowrap" }}>
      <div style={{ font: `600 26px/36px ${font.ui}`, color: color.soft }}>{label}</div><div style={{ marginTop: 6, font: `560 30px/42px ${font.mono}`, fontVariantLigatures: "none", color: color.ink }}>{value}</div>
    </div>
  );
};

/** Two values go from CodeMCP into one route in Cloudflare. */
const Dash = () => {
  const t = useT(), box = { x: 660, y: 200, w: 1164, h: 830 };
  if (t < T.dashIn || t > T.checkIn + 40) return null;
  return (
    <>
      <Callout x={100} y={262} from={T.dashIn + 20} to={T.dashOut}><Line icon="copy" text="From Technical details" /></Callout>
      <Value y={356} from={T.dashIn + 10} label="Public hostname" value={HOST} /><Value y={596} from={T.dashIn + 20} label="Service URL" value={SERVICE_URL} />
      <Window path={[{ at: 0, box: right(box) }, { at: T.dashIn, box, dur: 48 }, { at: T.dashOut, box: right(box), dur: 34 }]}>{(w, h) => (
        <Screen name="cf-dash" w={w} h={h} size={[1120, 700]} back={color.paper}
          shots={[{ key: "route", at: 0, view: { to: [244, 14, 676, 482], pad: 0 }, ui: <CloudflareRoute host={HOST} target={SERVICE_URL} hostname={T.hostname + 44} service={T.service + 44} add={T.add} /> }]}
          camera={[{ at: T.add + 6, to: [244, 14, 852, 608], pad: 0, dur: 34 }]}
          marks={[{ at: T.add + 44, until: T.dashOut, to: "route", tone: "green", pad: 5 }]}
          cursor={[{ at: T.add - 28, to: "add-route", click: T.add, gone: T.add + 16 }]}
        />
      )}</Window>
      <Signal way={HOST_WAY} moves={[{ at: T.hostname, dur: 44, to: 1 }]} gone={T.service - 20} /><Signal way={SERVICE_WAY} moves={[{ at: T.service, dur: 44, to: 1 }]} gone={T.add - 20} />
    </>
  );
};

const OnPage = () => {
  const t = useT();
  return <ControlCenter theme="light" dialog={<EnableNamedDialog theme="light" at={T.on + 5} until={T.enable + 4} />}><CloudflareNamed theme="light" token hostname={HOST} on={t >= T.enable + 6} route={t >= T.ready} /></ControlCenter>;
};

/** Where the copied address goes, for either chat. */
const Way = ({ y, from, app, step, aside }: { y: number; from: number; app: string; step: string; aside?: string }) => {
  const t = useT(), p = ramp(t, from, from + 34), out = ramp(t, T.checkOut, T.checkOut + 26, 0, 1, travel);
  return (
    <div style={{ position: "absolute", left: 96 - (1 - p) * 980 - out * 1000, top: y, width: 860, height: 170, boxSizing: "border-box", padding: "24px 34px", borderRadius: 16, background: color.paper, boxShadow: `0 0 0 1px ${color.line}, 0 26px 50px -34px rgb(80 56 36 / 0.5)`, whiteSpace: "nowrap" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", font: `620 40px/50px ${font.title}`, letterSpacing: "-0.02em", color: color.ink }}>{app}{aside && <span style={{ font: `560 29px/40px ${font.ui}`, letterSpacing: 0, color: color.soft }}>{aside}</span>}</div>
      <div style={{ marginTop: 16, font: `560 33px/44px ${font.ui}`, letterSpacing: "-0.01em", color: color.ink }}>{step}</div>
    </div>
  );
};

/** On, added to a chat, and asked something harmless. */
const Check = () => {
  const t = useT(), full = { x: 96, y: 238, w: 1728, h: 650 }, chat = { x: 988, y: 346, w: 836, h: 542 };
  if (t < T.checkIn || t > T.quickIn + 40) return null;
  const chip = ramp(t, T.ways + 14, T.ways + 34), out = ramp(t, T.checkOut, T.checkOut + 26, 0, 1, travel);
  return (
    <>
      <Window path={[{ at: 0, box: right(full) }, { at: T.checkIn, box: full, dur: 42 }, { at: T.split, box: left(full), dur: 36 }]}>{(w, h) => (
        <Screen name="cf-check" w={w} h={h} size={PAGE} back={color.paper}
          shots={[{ key: "named", at: 0, view: { to: "named-switch", max: 1 }, ui: <OnPage /> }]}
          camera={[{ at: T.on, to: "dialog", max: 1, dur: 30 }, { at: T.enable + 4, to: [0, 90, 820, 308], pad: 0, dur: 30 }]}
          cursor={[{ at: T.on - 22, to: "named-switch", click: T.on, gone: T.on + 6, dur: 26 }, { at: T.enable - 26, to: "confirm", click: T.enable, gone: T.enable + 6 }, { at: T.copy - 20, to: "named-copy", click: T.copy, dur: 22 }]}
        />
      )}</Window>
      <div style={{ position: "absolute", left: 96, top: 244, display: "flex", alignItems: "center", gap: 16, height: 76, padding: "0 30px 2px 24px", borderRadius: 38, background: color.paper, boxShadow: `inset 0 0 0 2.5px ${color.clay}`, font: `560 33px/74px ${font.mono}`, fontVariantLigatures: "none", color: color.ink, opacity: Math.min(chip, 1 - out), whiteSpace: "nowrap" }}><Icon name="copy" size={30} color={color.clay} />https://{HOST}/mcp</div>
      <Way y={346} from={T.ways} app="Claude" step="Connectors → Add custom connector → OAuth" aside={`as at ${clock(at("cl.add"))}`} />
      <Way y={532} from={T.ways + 8} app="ChatGPT" step="Plugins → + → Add custom MCP server → OAuth" />
      <Way y={718} from={T.ways + 16} app="Other MCP clients" step="A name, the MCP URL, OAuth" aside={`as at ${clock(at("oth.add"))}`} />
      <Window path={[{ at: 0, box: right(chat) }, { at: T.split + 6, box: chat, dur: 40 }, { at: T.checkOut, box: right(chat), dur: 28 }]}>{(w, h) => (
        <Screen name="cf-chat" w={w} h={h} size={[620, 402]} back={color.paper}
          shots={[{
            key: "chat", at: 0, ui: (
              <Chat app="Claude" connector={0} items={[
                { kind: "user", at: T.ask, text: "Which workspace is active?" },
                { kind: "tool", at: T.ask + 14, detail: "workspace_info", states: [{ at: T.ask + 14, label: "Running", look: "run" }, { at: T.answer - 8, label: "Done", look: "ok" }] },
                { kind: "say", at: T.answer, text: "The active workspace is **task-board**." },
              ]} />
            ),
          }]}
        />
      )}</Window>
      <GoOn x={748} y={928} from={T.back} to={T.checkOut + 14} />
    </>
  );
};

export const Cloudflare = () => (
  <>
    <ChapterTitle id="cloudflare" />
    <Say id="cf.token" x={96} y={92} w={1728} from={T.say} />
    {(["cf.named", "cf.dash", "cf.check", "cf.quick", "cf.oauth"] as const).map((id) => <Say key={id} id={id} x={96} y={92} w={1728} />)}
    <Tunnel /><Named /><Dash />
    <Callout x={100} y={920} from={T.dont} to={T.tokenOut + 4}><Line icon="circle-slash" text="Don't run the command. CodeMCP connects itself." /></Callout>
    <Slip text={TOKEN} icon="key" until={T.paste + 6} path={[
      { at: T.slip, box: { x: 846, y: 548, w: 600, h: 56 } }, { at: T.slip + 8, box: { x: 1224, y: 966, w: 600, h: 56 }, dur: 50 }, { at: T.paste - 34, box: { x: 660, y: 576, w: 600, h: 56 }, dur: 34 },
    ]} /><Check /><Quick /><Two />
  </>
);
