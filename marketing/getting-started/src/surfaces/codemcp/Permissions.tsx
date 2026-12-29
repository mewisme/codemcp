import { font, themes, type ThemeName } from "../../lib/design";
import { useTouch } from "../../ui/pointer";
import { Icon } from "../../ui/Icon";
import { Button } from "../vscode/controls";
import { Head, Heading, Row, Status, text } from "./kit";

export type Mode = "Read Only" | "Ask for Approval" | "Auto Execute" | "Trusted Workspace" | "Full Control";
type Verdict = "allow" | "ask" | "deny";

/** Every mode with its line in the list, its policy text and what it does with Read, Write, Execute, Network, Control. */
export const MODES: Record<Mode, { line: string; policy: string; does: [Verdict, Verdict, Verdict, Verdict, Verdict] }> = {
  "Read Only": { line: "Search and inspect files", policy: "MCP clients can read and search. Anything that changes something is refused.", does: ["allow", "deny", "deny", "deny", "deny"] },
  "Ask for Approval": { line: "Ask before changes", policy: "Reads run. Every change, command, web action and control asks you first.", does: ["allow", "ask", "ask", "ask", "ask"] },
  "Auto Execute": { line: "Run commands and tests", policy: "Commands, test runs, code cells and page scripts start without asking. Edits, other web actions and control still ask.", does: ["allow", "ask", "allow", "ask", "ask"] },
  "Trusted Workspace": { line: "Allow edits, commands and tests", policy: "Reads, edits, commands, test runs, code cells and page scripts start without asking. Other web actions and control still ask.", does: ["allow", "allow", "allow", "ask", "ask"] },
  "Full Control": { line: "No approval prompts", policy: "Nothing asks first: edits, commands, web actions and control all run.", does: ["allow", "allow", "allow", "allow", "allow"] },
};
export const VERDICT = { allow: { label: "Allow", icon: "pass", tone: "ok" }, ask: { label: "Ask first", icon: "clock", tone: "warn" }, deny: { label: "Denied", icon: "circle-slash", tone: "error" } } as const;
const KINDS = [["file", "Read and search", "read"], ["folder", "File changes", "write"], ["terminal", "Commands and tests", "execute"], ["browser", "Web actions", "network"], ["shield", "Control actions", "control"]] as const;

/** Access → Permissions. `mode` is in force, `shown` the one looked at. Anchors: `in-use`, `mode-read-only`, `mode-ask-for-approval`..., `detail`, `kind-read`..., `switch-to`. */
export const Permissions = ({ theme, workspace = "task-board", mode = "Ask for Approval", shown = mode }: { theme: ThemeName; workspace?: string; mode?: Mode; shown?: Mode }) => {
  const c = themes[theme], m = MODES[shown];
  return (
    <>
      <Head theme={theme} title="Permissions" aside={<Status a="in-use" theme={theme} tone={mode === "Full Control" ? "warn" : "ok"} icon="shield" label={`In use · ${mode}`} />} />
      <div style={{ marginTop: 4, ...text.small, color: c.text2 }}>This policy applies to {workspace}. Select a mode to review what it allows.</div>
      <div style={{ display: "grid", gridTemplateColumns: "340px 1fr", gap: 30, marginTop: 6 }}>
        <div>
          <Heading theme={theme}>Permission mode</Heading>
          {(Object.keys(MODES) as Mode[]).map((name) => <ModeRow key={name} theme={theme} name={name} current={name === mode} selected={name === shown} />)}
        </div>
        <div data-a="detail" style={{ paddingTop: 18 }}>
          <div style={{ font: `650 16px/22px ${font.ui}` }}>{shown}</div>
          <div style={{ ...text.small, color: c.text3, marginBottom: 6 }}>{shown === mode ? "Current policy for this workspace" : "Preview. Nothing changes until you switch."}</div>
          {KINDS.map(([icon, title, id], i) => { const v = VERDICT[m.does[i]!]; return <Row key={id} a={`kind-${id}`} theme={theme} first={i === 0} tight icon={icon} title={title}><Status theme={theme} tone={v.tone} icon={v.icon} label={v.label} /></Row>; })}
          {shown !== mode && <div style={{ marginTop: 10 }}><Button a="switch-to" theme={theme} look="primary" label={`Switch to ${shown}`} /></div>}
          <Heading theme={theme}>Policy details</Heading>
          <div data-a="policy" style={{ font: `450 13px/20px ${font.ui}`, color: c.text }}>{m.policy}</div>
        </div>
      </div>
    </>
  );
};

const ModeRow = ({ theme, name, current, selected }: { theme: ThemeName; name: Mode; current: boolean; selected: boolean }) => {
  const c = themes[theme], a = `mode-${name.toLowerCase().replaceAll(" ", "-")}`, { hover } = useTouch(a);
  return (
    <div data-a={a} style={{ display: "flex", alignItems: "center", padding: "9px 12px", borderBottom: `1px solid ${c.line}`, background: selected ? c.raised : hover ? c.surface : undefined, boxShadow: selected ? `inset 3px 0 0 ${c.accent}` : undefined }}>
      <div style={{ flex: 1 }}><div style={text.row}>{name}</div><div style={{ ...text.small, color: c.text3 }}>{MODES[name].line}</div>{current && <Status theme={theme} tone="ok" icon="pass" label="Current mode" />}</div>
      <Icon name="chevron-right" size={15} color={c.text3} />
    </div>
  );
};
