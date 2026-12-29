import { useT } from "../../lib/clock";
import { ramp } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";
import { Bars, box, Btn, Check, face, Input, Item, Label, Pop, Side, since, skins, Surface, Veil } from "./kit";

/**
 * ChatGPT's Plugins page with a custom MCP server that uses a tunnel. Every prop is the film frame of a click.
 * Anchors: "plus", "add-server", "tunnel", "choose", "tunnel-row", "auth", "risk", "create", "install", "installed", "new-chat". Made for 1120 x 760.
 */
export interface ChatGptPluginsProps { tunnel: string; menu?: number; form?: number; useTunnel?: number; list?: number; choose?: number; accept?: number; create?: number; install?: number }

const NewChat = () => {
  const s = skins.chatgpt, { hover } = useTouch("new-chat");
  return <div data-a="new-chat" style={{ height: 40, marginBottom: 6, borderRadius: 10, display: "flex", alignItems: "center", gap: 10, padding: "0 12px", background: hover ? s.bubble : undefined, ...face(16, 560, s.text) }}><Icon name="edit" size={18} color={s.text} />New chat</div>;
};

const Segments = ({ on }: { on: number }) => {
  const s = skins.chatgpt;
  return (
    <div style={{ position: "relative", height: 44, borderRadius: 12, background: s.bubble }}>
      <div style={{ position: "absolute", left: 4 + 254 * on, top: 4, width: 250, height: 36, borderRadius: 9, background: "#fff", boxShadow: `0 0 0 1.5px ${on > 0.5 ? s.main : s.strong}` }} />
      {["Server URL", "Tunnel"].map((m, i) => <div key={m} data-a={i ? "tunnel" : "server-url"} style={{ ...box(4 + 254 * i, 4, 250, 36), display: "grid", placeItems: "center", ...face(16, 580, (i === 1) === on > 0.5 ? s.text : s.soft) }}>{m}</div>)}
    </div>
  );
};

export const ChatGptPlugins = ({ tunnel, menu, form, useTunnel, list, choose, accept, create, install }: ChatGptPluginsProps) => {
  const t = useT(), s = skins.chatgpt;
  const on = useTunnel === undefined ? 0 : ramp(t, useTunnel, useTunnel + 10), chosen = since(t, choose), ok = since(t, accept), created = since(t, create), done = since(t, install);
  return (
    <Surface skin={s}>
      <Side name="ChatGPT" icon="extensions" here="Plugins" above={[90]} first={<NewChat />} />
      <div style={{ position: "absolute", left: 268, right: 48, top: 40 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><span style={face(28, 640, s.text)}>Plugins</span><Btn a="plus" icon="add" /></div>
        {created ? (
          <div data-a="row" style={{ marginTop: 34, height: 92, boxSizing: "border-box", borderRadius: s.radius, boxShadow: `inset 0 0 0 1.5px ${s.line}`, display: "flex", alignItems: "center", gap: 18, padding: "0 24px", opacity: ramp(t, create!, create! + 16) }}>
            <span style={{ width: 46, height: 46, borderRadius: 12, display: "grid", placeItems: "center", background: s.tint }}><Icon name="tools" size={23} color={s.text} /></span>
            <span style={{ flex: 1 }}><div style={face(18, 640, s.text)}>CodeMCP</div><div style={face(15, 450, s.soft)}>Tools: search, execute</div></span>
            {done ? <span data-a="installed" style={{ display: "flex", alignItems: "center", gap: 8, opacity: ramp(t, install!, install! + 12), ...face(17, 620, s.ok) }}><Icon name="pass-filled" size={20} />Installed</span> : <Btn a="install" label="Install" />}
          </div>
        ) : <div style={{ marginTop: 46 }}><Bars widths={[360, 470, 410]} gap={34} /></div>}
      </div>
      <Pop from={menu} to={form} origin="100% 0" style={{ right: 48, top: 88, width: 268, padding: 6 }}><Item a="add-server" icon="server" label="Add custom MCP server" /></Pop>
      <Veil from={form} to={create} />
      <Pop from={form} to={create} style={{ left: 300, top: 34, width: 568, height: 660 }}>
        <div style={{ ...box(28, 22, 512, 30), ...face(21, 640, s.text) }}>Add custom MCP server</div>
        <div style={box(28, 70, 512, 80)}><Label>Name</Label><Input a="name" value="CodeMCP" /></div>
        <div style={box(28, 160, 512, 80)}><Label>Connection</Label><Segments on={on} /></div>
        <div style={box(28, 248, 512, 44)}>
          {on > 0.5 ? <Input a="choose" mono on={since(t, list) && !chosen} hint="Choose a tunnel" value={chosen ? tunnel : undefined} end={<Icon name="chevron-down" size={18} color={s.soft} />} /> : <Input a="server" hint="https://" />}
        </div>
        <div style={box(28, 312, 512, 80)}><Label>Authentication</Label><Input a="auth" value={<span style={{ display: "block", width: 150, height: 9, borderRadius: 5, background: s.strong }} />} end={<Icon name="chevron-down" size={18} color={s.soft} />} /></div>
        <div style={{ ...box(28, 418, 512, 152), borderRadius: 14, background: "#F7EFE9", padding: "16px 18px" }}>
          <div style={{ display: "flex", gap: 12, ...face(16, 500, s.text) }}><Icon name="warning" size={20} color={s.wait} /><span>Custom MCP servers carry risk.<br />Connect only servers you trust.</span></div>
          <div data-a="risk" style={{ marginTop: 18, height: 50, borderRadius: 10, background: "#fff", display: "flex", alignItems: "center", gap: 12, padding: "0 14px", ...face(16, 600, s.text) }}><Check on={ok} />I understand and want to continue</div>
        </div>
        <div style={{ position: "absolute", right: 28, top: 596 }}><Btn a="create" label="Create as a plugin" look={ok ? "main" : "off"} /></div>
      </Pop>
      <Pop from={list} to={choose} origin="50% 0" style={{ left: 328, top: 332, width: 512, padding: 6 }}><Item a="tunnel-row" icon="link" label={tunnel} /></Pop>
    </Surface>
  );
};
