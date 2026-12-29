import type { ReactNode } from "react";
import { color, font, ramp } from "../../lib/design";
import { useT } from "../../lib/clock";
import { box, Btn, face, Input, Label, Side, skins, Surface } from "../../surfaces/clients/kit";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Window, type Box } from "../../ui/Window";
import { T } from "./plan";

/** The example token of the tunnel; CodeMCP asks for it in the next beat. */
export const TOKEN = "eyJ_EXAMPLE_not_a_real_tunnel_token";
const NAME = "task-board";
const SIZE: [number, number] = [1120, 700];

const s = skins.cloudflare;

const Heading = ({ y, children }: { y: number; children: string }) => <div style={{ ...box(268, y, 600, 30), ...face(19, 640, s.text) }}>{children}</div>;

/** One choice out of a few; the first is taken. */
const Chips = ({ y, label, items }: { y: number; label: string; items: string[] }) => (
  <div style={{ position: "absolute", left: 268, top: y }}>
    <Label>{label}</Label>
    <div style={{ display: "flex", gap: 8 }}>
      {items.map((x, i) => <span key={x} style={{ height: 34, display: "flex", alignItems: "center", padding: "0 15px", borderRadius: s.pill, background: i === 0 ? s.tint : s.raised, boxShadow: `inset 0 0 0 ${i === 0 ? 2 : 1.25}px ${i === 0 ? s.main : s.strong}`, whiteSpace: "nowrap", ...face(15, i === 0 ? 620 : 500, i === 0 ? s.main : s.text) }}>{x}</span>)}
    </div>
  </div>
);

const Later = ({ children }: { children: ReactNode }) => {
  const p = ramp(useT(), T.made + 4, T.made + 24);
  return p <= 0 ? null : <div style={{ opacity: p, transform: `translateY(${(1 - p) * 14}px)` }}>{children}</div>;
};

/**
 * Cloudflare's dashboard, Networking → Tunnels: the list, then "Create a Tunnel", which grows by the install step once the tunnel exists.
 * Anchors: `new-tunnel`, `tunnel-name`, `create-tunnel`, `command`, `token`, `token-start`, `token-end`.
 */
const Dashboard = () => {
  const t = useT(), form = t >= T.newTunnel + 5, made = t >= T.made + 4;
  const name = NAME.slice(0, Math.round(ramp(t, T.name, T.nameEnd, 0, NAME.length, (x) => x)));
  const picked = ramp(t, T.pick, T.picked, 0, 1, (x) => x);
  return (
    <Surface skin={s}>
      <Side name="Cloudflare" icon="type-hierarchy-sub" here="Tunnels" above={[]} first={<div style={{ padding: "4px 12px 0", ...face(15, 620, s.soft) }}>Networking</div>} />
      {!form ? (
        <>
          <div style={{ ...box(268, 34, 500, 40), ...face(26, 640, s.text) }}>Tunnels</div>
          <div style={{ position: "absolute", right: 48, top: 34 }}><Btn a="new-tunnel" icon="add" label="Create Tunnel" /></div>
          <div style={{ ...box(268, 104, 804, 210), borderRadius: s.radius, boxShadow: `inset 0 0 0 1.5px ${s.line}` }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", padding: "13px 20px", borderBottom: `1.5px solid ${s.line}`, ...face(15, 600, s.soft) }}><span>Name</span><span>Status</span><span>Routes</span></div>
            <div style={{ height: 150, display: "grid", placeItems: "center", ...face(16, 450, s.soft) }}>No tunnels yet</div>
          </div>
        </>
      ) : (
        <>
          <div style={{ ...box(268, 28, 600, 40), ...face(26, 640, s.text) }}>Create a Tunnel</div>
          <div style={box(268, 88, 420, 80)}><Label>Tunnel name</Label><Input a="tunnel-name" value={name === "" ? undefined : name} on={t < T.made} hint="Name" /></div>
          {!made && <div style={{ position: "absolute", left: 268, top: 190 }}><Btn a="create-tunnel" label="Create Tunnel" look={name === "" ? "off" : "main"} /></div>}
          <Later>
            <div style={{ ...box(720, 88, 352, 80) }}><Label>Tunnel ID</Label><div style={{ height: 44, display: "flex", alignItems: "center", ...face(15, 500, s.text, true) }}>example-tunnel-id</div></div>
            <Heading y={196}>Setup Environment</Heading>
            <Chips y={234} label="Operating System" items={["Windows", "macOS", "Debian", "Red Hat", "Docker"]} />
            <Chips y={316} label="Architecture" items={["64-bit", "32-bit"]} />
            <Heading y={412}>Install and Run</Heading>
            <div style={{ ...box(268, 454, 760, 64), borderRadius: s.radius, background: "#FBF4E2", boxShadow: "inset 0 0 0 1.25px #E3CF99", display: "flex", alignItems: "center", gap: 12, padding: "0 16px", ...face(14, 480, s.text) }}>
              <Icon name="shield" size={20} color="#855800" /><span><b style={{ fontWeight: 660 }}>Security Notice:</b> This token grants access to your account. Keep it secure and don't share it.</span>
            </div>
            <div data-a="command" style={{ ...box(268, 534, 760, 56), borderRadius: s.radius, background: s.side, boxShadow: `inset 0 0 0 1.25px ${s.strong}`, display: "flex", alignItems: "center", padding: "0 12px 0 16px", whiteSpace: "pre", font: `500 16px/24px ${font.mono}`, letterSpacing: "-0.02em", color: s.soft }}>
              cloudflared.exe service install <span data-a="token" style={{ position: "relative", color: color.ink, fontWeight: 600 }}>
                <span style={{ position: "absolute", left: -2, top: -4, bottom: -4, width: `calc(${picked * 100}% + ${picked * 4}px)`, borderRadius: 3, background: "rgb(198 97 63 / 0.26)" }} />
                <span data-a="token-start" style={{ position: "absolute", left: 0, top: 0, width: 4, height: 24 }} /><span data-a="token-end" style={{ position: "absolute", right: 0, top: 0, width: 4, height: 24 }} />
                <span style={{ position: "relative" }}>{TOKEN}</span>
              </span>
              <span style={{ marginLeft: "auto", display: "grid" }}><Icon name="copy" size={18} color={s.soft} /></span>
            </div>
          </Later>
        </>
      )}
    </Surface>
  );
};

const HERE: Box = { x: 96, y: 238, w: 1728, h: 650 };

/** From the list of tunnels to the one part of the install command that CodeMCP needs. */
export const Tunnel = () => {
  const t = useT();
  if (t > T.tokenOut + 50) return null;
  return (
    <Window path={[{ at: 0, box: { ...HERE, y: 1160 } }, { at: T.tokenIn, box: HERE, dur: 44 }, { at: T.tokenOut, box: { ...HERE, x: -1900 }, dur: 34 }]}>{(w, h) => (
      <Screen name="cf-token" fade={1} w={w} h={h} size={SIZE} back={color.paper}
        shots={[{ key: "tunnels", at: 0, view: { to: [0, 0, 1120, 421], pad: 0 }, ui: <Dashboard /> }]}
        camera={[{ at: T.made + 10, to: [0, 200, 1120, 421], pad: 0, dur: 36 }, { at: T.closer, to: [250, 414, 796, 286], pad: 0 }]}
        marks={[{ at: T.closer + 40, until: T.slip, to: "token", label: "This is the token", side: "bottom", pad: 6 }]}
        cursor={[
          { at: T.newTunnel - 24, to: "new-tunnel", click: T.newTunnel }, { at: T.made - 24, to: "create-tunnel", click: T.made, dur: 28, gone: T.made + 8 },
          { at: T.pick - 6, to: "token-start" }, { at: T.picked, to: "token-end", dur: T.picked - T.pick, gone: T.picked + 24 },
        ]}
      />
    )}</Window>
  );
};
