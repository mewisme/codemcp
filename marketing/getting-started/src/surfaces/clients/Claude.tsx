import { useT } from "../../lib/clock";
import { ramp, travel } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { box, Btn, face, Input, Item, Label, Pop, Radio, Side, since, skins, Surface, Veil } from "./kit";

/**
 * Claude's Connectors page. Every prop is the film frame of a click or an arrival; what is left out has not happened.
 * Anchors: "add", "add-custom", "url", "continue", "oauth", "add-connector", "row", "connect". Made for 1120 x 700.
 */
export interface ClaudeConnectorsProps {
  address: string;
  menu?: number; form?: number; focus?: number; paste?: number; next?: number; detected?: number; add?: number; connect?: number; connected?: number;
  /** Text under the name once connected, e.g. "Allowed: Read". */
  allowed?: string;
}

export const ClaudeConnectors = ({ address, menu, form, focus, paste, next, detected, add, connect, connected, allowed }: ClaudeConnectorsProps) => {
  const t = useT(), s = skins.claude;
  const pasted = since(t, paste), added = since(t, add), done = since(t, connected);
  const second = next === undefined ? 0 : ramp(t, next + 5, next + 27, 0, 1, travel);
  const host = address.replace(/^https?:\/\//, "").replace(/\/mcp$/, "");
  return (
    <Surface skin={s}>
      <Side name="Claude" icon="plug" here="Connectors" />
      <div style={{ position: "absolute", left: 268, right: 48, top: 40 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><span style={face(28, 640, s.text)}>Connectors</span><Btn a="add" label="Add" icon="add" /></div>
        <div style={{ marginTop: 6, ...face(16, 450, s.soft) }}>Let Claude use other services in your chats.</div>
        {added ? (
          <div data-a="row" style={{ marginTop: 32, height: 92, boxSizing: "border-box", borderRadius: s.radius, background: s.raised, boxShadow: `inset 0 0 0 1.5px ${s.line}`, display: "flex", alignItems: "center", gap: 18, padding: "0 22px", opacity: ramp(t, add!, add! + 16) }}>
            <span style={{ width: 46, height: 46, borderRadius: 12, display: "grid", placeItems: "center", background: s.tint }}><Icon name="plug" size={24} color={s.text} /></span>
            <span style={{ flex: 1 }}><div style={face(18, 640, s.text)}>CodeMCP</div><div style={face(15, 450, s.soft, !done)}>{done && allowed ? allowed : host}</div></span>
            {done ? <span data-a="connected" style={{ display: "flex", alignItems: "center", gap: 8, ...face(17, 620, s.ok), opacity: ramp(t, connected!, connected! + 12) }}><Icon name="pass-filled" size={20} />Connected</span>
              : since(t, connect) ? <span style={{ display: "flex", alignItems: "center", gap: 8, ...face(16, 560, s.wait) }}><Icon name="clock" size={18} />Waiting for sign-in…</span> : <Btn a="connect" label="Connect" />}
          </div>
        ) : <div style={{ marginTop: 32, height: 92, boxSizing: "border-box", borderRadius: s.radius, border: `1.5px dashed ${s.strong}`, display: "grid", placeItems: "center", ...face(16, 450, s.soft) }}>No connector yet</div>}
      </div>
      <Pop from={menu} to={form} origin="100% 0" style={{ right: 48, top: 88, width: 256, padding: 6 }}><Item a="add-custom" icon="link" label="Add custom connector" /></Pop>
      <Veil from={form} to={add} />
      <Pop from={form} to={add} style={{ left: 300, top: 118, width: 560, height: 238 + 182 * second }}>
        <div style={{ ...box(28, 22, 504, 30), ...face(21, 640, s.text) }}>Add custom connector</div>
        {second < 0.55 && (
          <div style={{ opacity: 1 - second / 0.4 }}>
            <div style={box(28, 74, 504, 80)}><Label>Remote MCP server URL</Label><Input a="url" mono on={since(t, focus)} hint="https://" value={pasted ? address : undefined} /></div>
            <div style={{ position: "absolute", right: 28, top: 172 }}><Btn a="continue" label="Continue" look={pasted ? "main" : "off"} /></div>
          </div>
        )}
        {second > 0.55 && (
          <div style={{ opacity: ramp(second, 0.6, 1, 0, 1, (x) => x) }}>
            <div style={box(28, 74, 504, 80)}><Label>Name</Label><Input a="name" value="CodeMCP" /></div>
            <div style={box(28, 168, 504, 180)}><Label>Sign-in method</Label>
              {["OAuth", "API key", "No sign-in"].map((m, i) => (
                <div key={m} data-a={i === 0 ? "oauth" : undefined} style={{ height: 46, marginBottom: 6, boxSizing: "border-box", borderRadius: 10, display: "flex", alignItems: "center", gap: 12, padding: "0 14px", boxShadow: `inset 0 0 0 ${i ? 1 : 2}px ${i ? s.line : s.main}`, ...face(16, i ? 480 : 620, i ? s.soft : s.text) }}>
                  <Radio on={i === 0} />{m}
                  {i === 0 && since(t, detected) && <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6, opacity: ramp(t, detected!, detected! + 10), ...face(15, 620, s.ok) }}><Icon name="check" size={17} />Detected</span>}
                </div>
              ))}
            </div>
            <div style={{ position: "absolute", right: 28, top: 360 }}><Btn a="add-connector" label="Add" /></div>
          </div>
        )}
      </Pop>
    </Surface>
  );
};
