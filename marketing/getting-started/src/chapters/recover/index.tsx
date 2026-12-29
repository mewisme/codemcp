import { color, font, ramp, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Chat } from "../../surfaces/clients";
import { ApplyDialog, Authentication, Clients, CloudflareNamed, ControlCenter, Overview, RevokeClientDialog } from "../../surfaces/codemcp";
import { CodeMcpSidebar, VSCode } from "../../surfaces/vscode";
import { ChapterTitle } from "../../ui/Chapter";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Callout, Say } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { T } from "./plan";

const PAGE: [number, number] = [820, 676];
const MID = { x: 400, y: 232, w: 1120, h: 798 }, SIDE = { x: -1200, y: 232, w: 1120, h: 798 }, FULL = { x: 96, y: 232, w: 1728, h: 798 };

/** The interfaces read the clock themselves: the Screen measures them at other moments than the one on screen. */
const OverviewPage = () => {
  const active = useT() >= T.activate + 6;
  return (
    <VSCode theme="light" folder="task-board" activity="codemcp" sideWidth={330} side={<CodeMcpSidebar theme="light" folder="task-board" state={active ? "active" : "inactive"} auth="OAuth + Bearer" />} tabs={[{ label: "CodeMCP", page: "codemcp", active: true }]} codemcp={active ? "active here" : "no active workspace"}>
      <ControlCenter theme="light" section="overview"><Overview theme="light" active={active} /></ControlCenter>
    </VSCode>
  );
};

/** The chat gets no answer, the Overview says why, one click later the same question works. */
const Fail = () => {
  const t = useT();
  if (t > T.stuck + 50) return null;
  return (
    <>
      <Window path={[{ at: 0, box: { ...MID, y: 1160 } }, { at: T.chat, box: MID }, { at: T.look, box: SIDE }, { at: T.back, box: MID, dur: 40 }, { at: T.away, box: SIDE, dur: 30 }]}>{(w, h) => (
        <Screen name="rec-chat" w={w} h={h} size={[700, 498]} back={color.paper}
          shots={[{
            key: "chat", at: 0, ui: (
              <Chat app="Claude" connector={0} items={[
                { kind: "user", at: T.ask, text: "Which workspace is active?" },
                { kind: "tool", a: "failed", at: T.ask + 14, detail: "workspace_info", states: [{ at: T.ask + 14, label: "Running", look: "run" }, { at: T.fail, label: "NotActive: no workspace is active", look: "no" }] },
                { kind: "user", at: T.retry, text: "Try again." },
                { kind: "tool", a: "works", at: T.retry + 12, detail: "workspace_info", states: [{ at: T.retry + 12, label: "Running", look: "run" }, { at: T.works, label: "task-board", look: "ok" }] },
              ]} />
            ),
          }]}
        />
      )}</Window>
      <Window path={[{ at: 0, box: { ...FULL, x: 2000 } }, { at: T.look, box: FULL }, { at: T.back, box: { ...FULL, x: 2000 }, dur: 40 }]}>{(w, h) => (
        <Screen name="rec-overview" w={w} h={h} back={color.paper}
          shots={[{ key: "overview", at: 0, view: { to: [0, 28, 800, 384], pad: 0 }, ui: <OverviewPage /> }]}
          marks={[{ at: T.look + 40, until: T.activate - 4, to: "side.workspace", pad: 4 }]}
          cursor={[{ at: T.activate - 24, to: "side.activate", click: T.activate, gone: T.activate + 14 }]}
        />
      )}</Window>
    </>
  );
};

const StuckPage = () => {
  const t = useT();
  return <ControlCenter theme="light"><CloudflareNamed theme="light" token hostname="mcp.example.com" on route retrying={t < T.ready} details={t >= T.details + 4 ? "open" : "closed"} /></ControlCenter>;
};

const ALSO = [["link", "OpenAI tunnel", "Reconnect, on its page"], ["globe", "Temporary address", "Stop and start again. The address changes."], ["shield", "Cloudflare still stuck?", "Allow outbound UDP 7844"]] as const;

/** A tunnel that says Reconnecting… and never arrives, until someone presses Reconnect. */
const Stuck = () => {
  const t = useT(), tall = { x: 96, y: 238, w: 1728, h: 650 }, low = { ...tall, h: 268 };
  if (t < T.stuck || t > T.page + 50) return null;
  const minutes = Math.round(ramp(t, T.minutes, T.minutesEnd, 1, 15, (x) => x)), out = ramp(t, T.stuckOut, T.stuckOut + 32, 0, 1, travel);
  return (
    <>
      <Window path={[{ at: 0, box: { ...tall, x: 2000 } }, { at: T.stuck, box: tall, dur: 42 }, { at: T.also, box: low, dur: 38 }, { at: T.stuckOut, box: { ...low, x: -1900 }, dur: 34 }]}>{(w, h) => (
        <Screen name="rec-stuck" w={w} h={h} size={[820, 800]} back={color.paper}
          shots={[{ key: "named", at: 0, view: { to: [0, 0, 820, 308], pad: 0 }, ui: <StuckPage /> }]}
          camera={[{ at: T.minutesEnd - 4, to: "details", max: 1, dur: 34 }, { at: T.details + 6, to: "reconnect", max: 1, dur: 30 }, { at: T.reconnect + 8, to: [0, 60, 820, 308], pad: 0, dur: 36 }, { at: T.also, to: [0, 124, 820, 127], pad: 0, dur: 38 }]}
          marks={[{ at: T.minutes, until: T.minutesEnd - 6, to: "named-state", pad: 6 }, { at: T.ready + 10, until: T.stuckOut, to: "named-state", tone: "green", pad: 6 }]}
          cursor={[{ at: T.details - 20, to: "details", click: T.details, dur: 22 }, { at: T.reconnect - 24, to: "reconnect", click: T.reconnect, dur: 30, gone: T.reconnect + 8 }]}
        />
      )}</Window>
      <Callout x={100} y={920} from={T.minutes} to={T.details - 4}><span style={{ display: "flex", alignItems: "center", gap: 14, fontWeight: 560 }}><Icon name="history" size={30} color={color.clay} />Still trying after {minutes} min</span></Callout>
      {ALSO.map(([icon, what, how], i) => {
        const p = ramp(t, T.also + 16 + i * 8, T.also + 50 + i * 8);
        return p <= 0 ? null : (
          <div key={what} style={{ position: "absolute", left: 96 - out * 1996, top: 548 + i * 148 + (1 - p) * 60, width: 1728, height: 128, boxSizing: "border-box", padding: "0 40px", display: "flex", alignItems: "center", gap: 26, borderRadius: 16, background: color.paper, boxShadow: `0 0 0 1px ${color.line}, 0 26px 50px -34px rgb(80 56 36 / 0.5)`, opacity: p, whiteSpace: "nowrap" }}>
            <Icon name={icon} size={42} color={color.soft} /><span style={{ width: 540, font: `620 42px/54px ${font.title}`, letterSpacing: "-0.022em", color: color.ink }}>{what}</span><span style={{ font: `560 35px/46px ${font.ui}`, letterSpacing: "-0.012em", color: color.ink }}>{how}</span>
          </div>
        );
      })}
    </>
  );
};

const LAMPS = [["Claude", "account", T.revoked + 10], ["Other clients on this address", "organization", T.closed + 14], ["The address itself", "globe", T.closed + 4]] as const;

/** Who can still get in: revoking turns off one, closing the address turns off all. */
const Lamps = () => {
  const t = useT();
  if (t < T.lamps) return null;
  return LAMPS.map(([name, icon, off], i) => {
    const p = ramp(t, T.lamps + i * 8, T.lamps + i * 8 + 28), out = ramp(t, T.leave, T.leave + 16, 0, 1, travel), dark = t >= off;
    const tone = dark ? color.red : color.green;
    return (
      <div key={name} style={{ position: "absolute", left: 96 + [0, 470, 1210][i]!, top: 916 + (1 - p) * 40 + out * 260, width: [446, 716, 518][i]!, height: 112, boxSizing: "border-box", padding: "0 26px", display: "flex", alignItems: "center", gap: 18, borderRadius: 14, background: dark ? "transparent" : color.paper, boxShadow: `inset 0 0 0 2px ${dark ? color.lineStrong : tone}`, opacity: Math.min(1, p * 1.5), whiteSpace: "nowrap" }}>
        <Icon name={icon} size={36} color={dark ? color.soft : color.ink} />
        <div style={{ flex: 1 }}>
          <div style={{ font: `620 30px/38px ${font.ui}`, color: dark ? color.soft : color.ink }}>{name}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, font: `600 26px/34px ${font.ui}`, color: tone, opacity: dark ? ramp(t, off, off + 14, 0.2, 1) : 1 }}><Icon name={dark ? "circle-slash" : "pass-filled"} size={25} />{dark ? (i === 0 ? "Refused" : i === 1 ? "No way in" : "Closed") : i === 2 ? "Open" : "Can connect"}</div>
        </div>
      </div>
    );
  });
};

const ClientsPage = () => (
  <ControlCenter theme="light" dialog={<RevokeClientDialog theme="light" at={T.revoke + 5} until={T.revoked + 4} />}>
    <Clients theme="light" clients={[{ name: "Claude", scopes: "Read, Write, Execute (high risk)", status: useT() >= T.revoked + 6 ? "revoked" : "active" }]} />
  </ControlCenter>
);
const SignInPage = () => {
  const t = useT();
  return <ControlCenter theme="light" dialog={<ApplyDialog theme="light" turn="off" brief at={T.save + 5} until={T.apply + 4} />}><Authentication theme="light" oauth={t < T.off + 4} saved={t < T.closed} address="calm-river-demo.trycloudflare.com" /></ControlCenter>;
};

/** Authorized clients, then the switch that opened the address. */
const Stop = () => {
  const t = useT(), box = { x: 96, y: 238, w: 1728, h: 650 };
  if (t < T.page) return null;
  return (
    <Window path={[{ at: 0, box: { ...box, x: 2000 } }, { at: T.page, box, dur: 42 }, { at: T.others, box: { ...box, x: -1900 }, dur: 34 }]}>{(w, h) => (
      <Screen name="rec-stop" fade={1} w={w} h={h} size={PAGE} back={color.paper}
        shots={[
          {
            key: "clients", at: 0, view: { to: [0, 52, 820, 308], pad: 0 },
            ui: <ClientsPage />,
          },
          {
            key: "sign-in", at: T.sign, view: { to: [0, 240, 820, 308], pad: 0 },
            ui: <SignInPage />,
          },
        ]}
        camera={[{ at: T.revoke, to: "dialog", max: 1, dur: 30 }, { at: T.revoked + 8, to: [0, 150, 820, 308], pad: 0, dur: 33 }, { at: T.save, to: "dialog", max: 1, dur: 30 }, { at: T.apply + 8, to: [0, 240, 820, 308], pad: 0, dur: 30 }]}
        cursor={[
          { at: T.revoke - 26, to: "revoke1", click: T.revoke, gone: T.revoke + 8 }, { at: T.revoked - 26, to: "confirm", click: T.revoked, gone: T.revoked + 14 },
          { at: T.off - 20, to: "oauth", click: T.off, dur: 20 }, { at: T.save - 20, to: "save", click: T.save, dur: 15, gone: T.save + 6 }, { at: T.apply - 24, to: "confirm", click: T.apply, gone: T.apply + 12 },
        ]}
      />
    )}</Window>
  );
};

const OTHERS = [["link", "OpenAI tunnel", "Access → Connections → OpenAI → off"], ["cloud", "Cloudflare", "Named off · Quick: Stop tunnel"], ["key", "Local", "Revoke the token, Local MCP off"]] as const;

/** The same step for the routes that do not use the OAuth address. */
const Others = () => {
  const t = useT();
  if (t < T.others + 6) return null;
  const out = ramp(t, T.leave, T.leave + 16, 0, 1, travel);
  return OTHERS.map(([icon, route, how], i) => {
    const p = ramp(t, T.others + 6 + i * 7, T.others + 42 + i * 7, 0, 1, travel);
    return (
      <div key={route} style={{ position: "absolute", left: 96 + (1 - p) * 1900 - out * 1900, top: 246 + i * 216, width: 1728, height: 192, boxSizing: "border-box", padding: "0 48px", display: "flex", alignItems: "center", gap: 30, borderRadius: 18, background: color.paper, boxShadow: `0 0 0 1px ${color.line}, 0 26px 50px -34px rgb(80 56 36 / 0.5)`, whiteSpace: "nowrap" }}>
        <Icon name={icon} size={50} color={color.soft} /><span style={{ width: 520, font: `620 48px/60px ${font.title}`, letterSpacing: "-0.024em", color: color.ink }}>{route}</span>
        <span style={{ font: `580 38px/50px ${font.ui}`, letterSpacing: "-0.012em", color: color.ink }}>{how}</span>
      </div>
    );
  });
};

export const Recover = () => (
  <>
    <ChapterTitle id="recover" />
    <Say id="rec.fail" x={96} y={92} w={1728} from={T.say} /><Say id="rec.reconnect" x={96} y={92} w={1728} /><Say id="rec.revoke" x={96} y={92} w={1728} /><Say id="rec.stop" x={96} y={92} w={1728} to={T.leave + 14} />
    <Fail /><Stuck /><Stop /><Others /><Lamps />
  </>
);
