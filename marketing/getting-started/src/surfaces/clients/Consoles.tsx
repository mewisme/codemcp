import type { ReactNode } from "react";
import { useT } from "../../lib/clock";
import { ramp } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { box, Btn, Check, face, Input, Label, Pop, Radio, Side, since, skins, Surface, Veil } from "./kit";

const Fact = ({ name, children }: { name: string; children: ReactNode }) => <div style={{ display: "grid", gap: 3 }}><span style={face(15, 480, skins.openai.soft)}>{name}</span>{children}</div>;

/** OpenAI Platform, Tunnels: the tunnel for the ChatGPT workspace and its ID. `made` is the frame it was created, `copied` the click. Anchors: "create-tunnel", "workspace", "tunnel-id", "copy-id". 1120 x 700. */
export const OpenAiTunnels = ({ tunnel, made = -1e6, copied }: { tunnel: string; made?: number; copied?: number }) => {
  const t = useT(), s = skins.openai, there = t >= made;
  return (
    <Surface skin={s}>
      <Side name="OpenAI Platform" icon="link" here="Tunnels" />
      <div style={{ position: "absolute", left: 268, width: 584, top: 40 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><span style={face(26, 640, s.text)}>Tunnels</span><Btn a="create-tunnel" label="Create tunnel" icon="add" look={there ? "quiet" : "main"} /></div>
        {there && (
          <div style={{ marginTop: 30, borderRadius: s.radius, boxShadow: `inset 0 0 0 1.5px ${s.line}`, padding: "24px 26px", display: "grid", gap: 24, opacity: ramp(t, made, made + 16) }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, ...face(19, 640, s.text) }}><Icon name="link" size={20} />task-board</div>
            <span data-a="workspace"><Fact name="ChatGPT workspace"><span style={{ display: "flex", alignItems: "center", gap: 8, ...face(17, 560, s.text) }}><Icon name="check" size={18} color={s.ok} />Your workspace</span></Fact></span>
            <Fact name="Tunnel ID"><div style={{ display: "flex", gap: 12 }}><Input a="tunnel-id" mono value={tunnel} style={{ flex: 1 }} /><Btn a="copy-id" look="quiet" icon={since(t, copied) ? "check" : "copy"} label={since(t, copied) ? "Copied" : "Copy"} style={{ height: 44, width: 116 }} /></div></Fact>
          </div>
        )}
      </div>
    </Surface>
  );
};

/** OpenAI Platform, API keys: a restricted key for the tunnel only. Frames: `form` opens, `restricted`, `rights` ticked, `create`, `copied`. Anchors: "new-key", "restricted", "tunnels", "create-key", "key", "copy-key". 1120 x 700. */
export const OpenAiKeys = ({ secret, form, restricted, rights, create, copied }: { secret: string; form?: number; restricted?: number; rights?: number; create?: number; copied?: number }) => {
  const t = useT(), s = skins.openai, narrow = since(t, restricted), made = since(t, create);
  return (
    <Surface skin={s}>
      <Side name="OpenAI Platform" icon="key" here="API keys" />
      <div style={{ position: "absolute", left: 268, right: 48, top: 40, display: "flex", justifyContent: "space-between", alignItems: "center" }}><span style={face(26, 640, s.text)}>API keys</span><Btn a="new-key" label="Create new secret key" icon="add" /></div>
      <Veil from={form} />
      <Pop from={form} style={{ left: 290, top: 110, width: 580, height: made ? 236 : 420 }}>
        <div style={{ ...box(28, 24, 524, 30), ...face(21, 640, s.text) }}>{made ? "Save your key" : "Create new secret key"}</div>
        {made ? (
          <div style={{ ...box(28, 84, 524, 200), opacity: ramp(t, create!, create! + 12) }}>
            <Label>Secret key</Label>
            <div style={{ display: "flex", gap: 12 }}><Input a="key" mono value={secret} style={{ flex: 1 }} /><Btn a="copy-key" icon={since(t, copied) ? "check" : "copy"} label={since(t, copied) ? "Copied" : "Copy"} style={{ height: 44, width: 116 }} /></div>
            <div style={{ marginTop: 26, display: "flex", alignItems: "center", gap: 10, ...face(16, 520, s.text) }}><Icon name="lock" size={18} color={s.soft} />Restricted · Tunnels: Read + Use</div>
          </div>
        ) : (
          <>
            <div style={box(28, 78, 524, 76)}><Label>Permissions</Label>
              <div style={{ display: "flex", gap: 30, height: 34, alignItems: "center" }}>{["All", "Restricted", "Read only"].map((m) => {
                const on = m === (narrow ? "Restricted" : "All");
                return <span key={m} data-a={m === "Restricted" ? "restricted" : undefined} style={{ display: "flex", alignItems: "center", gap: 9, ...face(17, on ? 620 : 480, on ? s.text : s.soft) }}><Radio on={on} />{m}</span>;
              })}</div>
            </div>
            <div style={{ ...box(28, 172, 524, 140), borderRadius: 10, boxShadow: `inset 0 0 0 1.5px ${s.line}`, opacity: narrow ? 1 : 0.35 }}>
              <div data-a="tunnels" style={{ height: 70, display: "flex", alignItems: "center", gap: 22, padding: "0 20px", ...face(17, 620, s.text) }}><span style={{ flex: 1 }}>Tunnels</span>{["Read", "Use"].map((r) => <span key={r} style={{ display: "flex", alignItems: "center", gap: 9 }}><Check on={since(t, rights)} />{r}</span>)}</div>
              <div style={{ height: 70, boxSizing: "border-box", borderTop: `1px solid ${s.line}`, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 20px", ...face(16, 450, s.soft) }}>Everything else<span>None</span></div>
            </div>
            <div style={{ position: "absolute", right: 28, bottom: 26 }}><Btn a="create-key" label="Create secret key" look={since(t, rights) ? "main" : "off"} /></div>
          </>
        )}
      </Pop>
    </Surface>
  );
};

/** Cloudflare's dashboard, a published application on a Named Tunnel. Frames: `hostname` and `service` filled, `add` clicked. Anchors: "hostname", "path", "service", "add-route", "route". 1120 x 700. */
export const CloudflareRoute = ({ host = "mcp.example.com", target, tunnel = "task-board", hostname, service, add }: { host?: string; target: string; tunnel?: string; hostname?: number; service?: number; add?: number }) => {
  const t = useT(), s = skins.cloudflare, added = since(t, add);
  return (
    <Surface skin={s}>
      <Side name="Cloudflare" icon="type-hierarchy-sub" here="Tunnels" />
      <div style={{ position: "absolute", left: 268, right: 48, top: 34 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, ...face(15, 480, s.soft) }}>Networking<Icon name="chevron-right" size={15} />Tunnels<Icon name="chevron-right" size={15} />{tunnel}</div>
        <div style={{ marginTop: 6, ...face(26, 640, s.text) }}>{added ? "Routes" : "Add route: Published application"}</div>
        {added ? (
          <div data-a="route" style={{ marginTop: 28, height: 84, boxSizing: "border-box", borderRadius: s.radius, boxShadow: `inset 0 0 0 1.5px ${s.line}`, display: "flex", alignItems: "center", gap: 14, padding: "0 22px", opacity: ramp(t, add!, add! + 14), ...face(17, 600, s.text) }}><Icon name="globe" size={20} color={s.soft} />{host}<Icon name="arrow-right" size={18} color={s.soft} /><span style={face(16, 500, s.text, true)}>{target}</span></div>
        ) : (
          <div style={{ marginTop: 28, width: 620, display: "grid", gap: 20 }}>
            <div><Label>Hostname</Label><Input a="hostname" value={since(t, hostname) ? host : undefined} hint="app.example.com" /></div>
            <div><Label>Path</Label><Input a="path" hint="Leave empty" /></div>
            <div><Label>Service URL</Label><Input a="service" mono value={since(t, service) ? target : undefined} hint="http://" /></div>
            <div><Btn a="add-route" label="Add route" look={since(t, service) ? "main" : "off"} /></div>
          </div>
        )}
      </div>
    </Surface>
  );
};
