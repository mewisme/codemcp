import { useT } from "../../lib/clock";
import { ramp } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { box, Btn, face, Input, Label, Pop, Radio, Side, since, skins, Surface, Veil } from "./kit";

/**
 * The MCP server settings that most clients share, in a client of no particular make. Every prop is the film frame of a click or an arrival.
 * Anchors: "add-server", "name", "url", "oauth", "api-key", "connect". Made for 1120 x 640.
 */
export const McpClient = ({ address, form, name, url, oauth, connect }: { address: string; form?: number; name?: number; url?: number; oauth?: number; connect?: number }) => {
  const t = useT(), s = skins.neutral, ready = since(t, oauth), waiting = since(t, connect);
  return (
    <Surface skin={s}>
      <Side name="Your MCP client" icon="server" here="MCP servers" above={[96]} />
      <div style={{ position: "absolute", left: 268, right: 48, top: 40 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><span style={face(28, 640, s.text)}>MCP servers</span><Btn a="add-server" label="Add server" icon="add" /></div>
        {waiting ? (
          <div style={{ marginTop: 32, height: 92, boxSizing: "border-box", borderRadius: s.radius, background: s.raised, boxShadow: `inset 0 0 0 1.5px ${s.line}`, display: "flex", alignItems: "center", gap: 18, padding: "0 22px", opacity: ramp(t, connect!, connect! + 16) }}>
            <Icon name="server" size={26} color={s.text} /><span style={{ flex: 1, ...face(18, 640, s.text) }}>CodeMCP</span><span style={{ display: "flex", alignItems: "center", gap: 8, ...face(16, 560, s.wait) }}><Icon name="clock" size={18} />Waiting for sign-in…</span>
          </div>
        ) : <div style={{ marginTop: 32, height: 92, boxSizing: "border-box", borderRadius: s.radius, border: `1.5px dashed ${s.strong}`, display: "grid", placeItems: "center", ...face(16, 450, s.soft) }}>No server yet</div>}
      </div>
      <Veil from={form} to={connect} />
      <Pop from={form} to={connect} style={{ left: 280, top: 60, width: 600, height: 434 }}>
        <div style={{ ...box(28, 22, 544, 30), ...face(21, 640, s.text) }}>Add server</div>
        <div style={box(28, 74, 544, 80)}><Label>Name</Label><Input a="name" value={since(t, name) ? "CodeMCP" : undefined} hint="A name you recognise" on={since(t, name) && !since(t, url)} /></div>
        <div style={box(28, 168, 544, 80)}><Label>MCP server URL</Label><Input a="url" mono value={since(t, url) ? address : undefined} hint="https://" on={since(t, url) && !ready} /></div>
        <div style={box(28, 262, 544, 80)}><Label>Authentication</Label>
          <div style={{ display: "flex", gap: 10 }}>{(["OAuth", "API key", "None"] as const).map((m) => {
            const on = ready && m === "OAuth";
            return <div key={m} data-a={m === "OAuth" ? "oauth" : m === "API key" ? "api-key" : undefined} style={{ flex: 1, height: 46, borderRadius: s.radius, display: "flex", alignItems: "center", gap: 11, padding: "0 14px", boxShadow: `inset 0 0 0 ${on ? 2 : 1.5}px ${on ? s.main : s.line}`, ...face(16, on ? 620 : 480, on ? s.text : s.soft) }}><Radio on={on} />{m}</div>;
          })}</div>
        </div>
        <div style={{ position: "absolute", right: 28, top: 372 }}><Btn a="connect" label="Connect" look={ready ? "main" : "off"} /></div>
      </Pop>
    </Surface>
  );
};
