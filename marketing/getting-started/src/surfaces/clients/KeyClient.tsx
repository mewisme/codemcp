import { useT } from "../../lib/clock";
import { ramp } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { Btn, face, Input, Label, since, skins, Surface } from "./kit";

/** The server settings of an app that signs in with a key. Frames: `focus`, `paste`, `save`. Anchors: "server", "key", "save", "saved". Made for 560 x 640. */
export const KeyClient = ({ name = "Local LLM app", server, focus, paste, save }: { name?: string; server: string; focus?: number; paste?: number; save?: number }) => {
  const t = useT(), s = skins.practice, pasted = since(t, paste);
  return (
    <Surface skin={s}>
      <div style={{ height: 48, boxSizing: "border-box", display: "flex", alignItems: "center", padding: "0 24px", background: s.side, borderBottom: `1px solid ${s.line}`, ...face(17, 650, s.text) }}>{name}<span data-a="model" style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, ...face(16, 500, s.soft) }}><Icon name="chip" size={18} />local model</span></div>
      <div style={{ padding: "26px 28px", display: "grid", gap: 22 }}>
        <div style={face(24, 640, s.text)}>MCP server: CodeMCP</div>
        <div><Label>URL (Streamable HTTP)</Label><Input a="server" mono value={server || undefined} hint="http://" /></div>
        <div><Label>Key</Label><Input a="key" mono on={since(t, focus) && !since(t, save)} hint="Paste the key" value={pasted ? "••••••••••••••••••••••••" : undefined} end={pasted ? <Icon name="lock" size={17} color={s.soft} /> : undefined} /></div>
        <div style={face(16, 450, s.soft)}>Auth <span style={face(16, 600, s.text)}>Bearer</span></div>
        <div style={{ display: "flex", alignItems: "center", gap: 18, height: 40 }}>
          <Btn a="save" label="Save" look={pasted ? "main" : "off"} />
          {since(t, save) && <span data-a="saved" style={{ display: "flex", alignItems: "center", gap: 8, opacity: ramp(t, save!, save! + 12), ...face(17, 600, s.ok) }}><Icon name="pass-filled" size={19} />Saved</span>}
        </div>
      </div>
    </Surface>
  );
};
