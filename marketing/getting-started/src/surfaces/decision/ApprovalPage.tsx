import type { ReactNode } from "react";
import transcript from "../../../demo/recorded/transcript.json" with { type: "json" };
import { font, themes, type ThemeName } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { Answer, Disclosure, Facts, isSent, Page, row, Scope, Waiting } from "./parts";

/** What a client asks for, in the arguments of the real tool. */
export type ApprovalRequest =
  | { tool: "edit_file"; path: string; edits: { oldText: string; newText: string }[] }
  | { tool: "write_file"; path: string; content: string }
  | { tool: "run_command"; command: string }
  | { tool: "ast_grammar_install"; language: string }
  | { tool: "debug_breakpoint_add"; path: string; line: number };

/** The words of the recorded page of one tool and client. */
const recorded = (client: string, tool: string): string[] =>
  (transcript as { client: string; tool: string; approval?: { text: string[] } | null }[]).find((x) => x.client === client && x.tool === tool && x.approval)?.approval?.text ?? [];
const after = (text: string[], label: string): string => {
  const value = text[text.indexOf(label) + 1];
  if (!text.includes(label) || !value) throw new Error(`the recording has no "${label}"`);
  return value;
};
/** The client of the main route and the client of the practice, as the gateway names them. */
export const PRINCIPAL = { claude: after(recorded("Claude", "edit_file"), "Requested by"), practice: after(recorded("Practice client", "edit_file"), "Requested by") };

export interface ApprovalProps {
  theme: ThemeName;
  request: ApprovalRequest;
  workspace?: string;
  /** Who asks: `PRINCIPAL.claude` or `PRINCIPAL.practice`. The page never names the chat. */
  principal?: string;
  /** Film frame at which the page opened: the countdown of ten minutes starts there. */
  openedAt: number;
  /** Film frame of the click on an answer. Afterwards the page says "Decision sent" and the buttons are off. */
  decidedAt?: number;
  /** How far the content is scrolled, in px. */
  scroll?: number;
  /** Names for pieces of the shown code: `{ bad: '\\"Maya\\"' }` gives its first occurrence `data-a="bad"`. */
  anchors?: Record<string, string>;
}

const MINUTES = 10;
const COLOR = {
  light: { string: "#A31515", keyword: "#0000FF", comment: "#008000", number: "#098658" },
  dark: { string: "#CE9178", keyword: "#569CD6", comment: "#6A9955", number: "#B5CEA8" },
} as const;
const JS = /(\/\/.*)|("(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\/(?:[^/\\\s]|\\.)+\/(?=[),]))|\b(import|from|const|let|return|function|export|new|if|else|true|false|null|undefined)\b|\b(\d+)\b/g;
const JSON_STRING = /()("(?:[^"\\]|\\.)*")/g;

/** Coloured pieces of a line, cut again at the borders of the named pieces. */
function pieces(text: string, js: boolean, theme: ThemeName, named: { a: string; from: number; to: number }[]): ReactNode[] {
  const runs: { from: number; to: number; color?: string }[] = [];
  let end = 0;
  for (const m of text.matchAll(js ? JS : JSON_STRING)) {
    if (m.index > end) runs.push({ from: end, to: m.index });
    const c = COLOR[theme];
    runs.push({ from: m.index, to: m.index + m[0].length, color: m[1] ? c.comment : m[2] ? c.string : m[3] ? c.keyword : c.number });
    end = m.index + m[0].length;
  }
  if (end < text.length) runs.push({ from: end, to: text.length });
  const draw = (from: number, to: number) => runs.filter((r) => r.to > from && r.from < to).map((r) => <span key={r.from} style={{ color: r.color }}>{text.slice(Math.max(from, r.from), Math.min(to, r.to))}</span>);
  const out: ReactNode[] = [];
  let at = 0;
  for (const n of [...named].sort((a, b) => a.from - b.from)) {
    out.push(<span key={`p${at}`}>{draw(at, n.from)}</span>, <span key={n.a} data-a={n.a}>{draw(n.from, n.to)}</span>);
    at = n.to;
  }
  out.push(<span key={`p${at}`}>{draw(at, text.length)}</span>);
  return out;
}

const CodeBlock = ({ theme, heading, text, js, off, anchors = {} }: { theme: ThemeName; heading: string; text: string; js: boolean; off: boolean; anchors?: Record<string, string> }) => {
  const c = themes[theme];
  const lines = text.replace(/\n$/, "").split("\n");
  const where = Object.entries(anchors).map(([a, piece]) => {
    const line = lines.findIndex((l) => l.includes(piece));
    if (line < 0) throw new Error(`the approval shows no ${piece}`);
    const from = lines[line]!.indexOf(piece);
    return { a, line, from, to: from + piece.length };
  });
  return (
    <div data-a="code" style={{ borderRadius: 7, background: c.surface, boxShadow: `inset 0 0 0 1px ${c.line}`, overflow: "hidden" }}>
      <div style={{ ...row(8), height: 38, padding: "0 12px 0 13px", color: c.text2 }}>
        <Icon name="code" size={16} /><span style={{ flex: 1, fontWeight: 600 }}>{heading}</span>
        <span style={{ display: "grid", placeItems: "center", width: 28, height: 28, borderRadius: 6, background: c.raised }}><Icon name="word-wrap" size={16} /></span>
        <span style={{ ...row(6), marginLeft: 12 }}><Icon name="copy" size={15} />Copy</span>
        <span style={{ ...row(6), marginLeft: 16, opacity: off ? 0.5 : 1 }}><Icon name="link-external" size={15} />Open in Editor</span>
      </div>
      <div style={{ padding: "5px 14px 11px", font: `400 14px/22px ${font.mono}`, fontVariantLigatures: "none", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {lines.map((l, i) => (
          <div key={i} data-a={`line${i + 1}`} style={{ position: "relative", paddingLeft: "4ch", minHeight: 22 }}>
            <span style={{ position: "absolute", left: 0, width: "2.6ch", textAlign: "right", color: c.text3 }}>{i + 1}</span>
            {pieces(l, js, theme, where.filter((w) => w.line === i))}
          </div>
        ))}
      </div>
    </div>
  );
};

const KIND = {
  write: { title: "Review file change", lead: "A client wants to change files in the active workspace." },
  execute: { title: "Review command", lead: "A client wants to run a command in the active workspace." },
  network: { title: "Review network access", lead: "A client wants to use the network from the active workspace." },
  control: { title: "Review CodeMCP change", lead: "A client wants to change CodeMCP state." },
} as const;
const OF = {
  edit_file: { kind: "write", session: "Allow changes to this path for the session" },
  write_file: { kind: "write", session: "Allow changes to this path for the session" },
  run_command: { kind: "execute", session: "Allow this exact command for the session" },
  ast_grammar_install: { kind: "network", session: "Allow for this session" },
  debug_breakpoint_add: { kind: "control", session: "Allow breakpoint changes for the session" },
} as const;

/** The approval page of CodeMCP, as an editor tab. It fills its parent. */
export const ApprovalPage = ({ theme, request: r, workspace = "task-board", principal = PRINCIPAL.claude, openedAt, decidedAt, scroll, anchors }: ApprovalProps) => {
  const sent = isSent(useT(), decidedAt);
  const c = themes[theme];
  const of = OF[r.tool], kind = KIND[of.kind];
  const rooted = r.tool === "edit_file" || r.tool === "write_file" || r.tool === "run_command";
  const who = [{ a: "requestedBy", label: "Requested by", value: principal }, { a: "inWorkspace", label: "Workspace", value: `${workspace} — local${rooted ? " · root 0" : ""}` }];
  const text = (value: string, a?: string) => <div><span data-a={a} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{value}</span></div>;
  const block = (heading: string, code: string, js = false) => <CodeBlock theme={theme} heading={heading} text={code} js={js} off={sent} anchors={anchors} />;
  return (
    <Page theme={theme} name={`CodeMCP · ${r.tool}`} workspace={workspace} title={kind.title} lead={kind.lead} sent={sent} scroll={scroll} footer={
      <>
        <div style={{ ...row(16), justifyContent: "space-between" }}>
          <div style={{ minWidth: 0 }}><Waiting theme={theme} note="No changes applied" openedAt={openedAt} seconds={MINUTES * 60} /></div>
          <div data-a="answers" style={{ ...row(8), flex: "none" }}>
            <Answer a="deny" theme={theme} look="danger" disabled={sent} focus>Deny</Answer>
            <Answer a="session" theme={theme} look="plain" disabled={sent}>Allow for this session</Answer>
            <Answer a="once" theme={theme} look="main" disabled={sent}>Allow once</Answer>
          </div>
        </div>
        <div style={{ marginTop: 6, textAlign: "right", fontSize: 12, color: c.text2 }}><span data-a="sessionScope">{of.session}</span></div>
      </>
    }>
      {r.tool === "edit_file" && block("Exact edits as requested", JSON.stringify({ edits: r.edits.map((e) => ({ newText: e.newText, oldText: e.oldText })), path: r.path }, null, 2))}
      {r.tool === "write_file" && block(`Complete content of the new file ${r.path}`, r.content, true)}
      {r.tool === "run_command" && block("Exact command", r.command)}
      {r.tool === "run_command" ? (
        <Facts theme={theme} facts={[
          ...who, { a: "shell", label: "Shell", value: "Embedded bash engine (bundled, not a sandbox). If the host has none: PowerShell 7, Windows PowerShell, cmd.exe (Windows) or /bin/sh" },
          { a: "directory", label: "Directory", value: "(workspace root)" }, { a: "timeout", label: "Timeout", value: "600 s" },
        ]} />
      ) : <Facts theme={theme} facts={who} />}
      {(r.tool === "edit_file" || r.tool === "write_file") && <Facts theme={theme} facts={[{ a: "file", label: "File", value: r.path }, { label: "Workspace root index", value: "0" }]} />}
      {r.tool === "edit_file" && text([`${r.edits.length} edit(s)`, "", ...r.edits.map((e) => `- replace “${e.oldText}” with “${e.newText}”`)].join("\n"))}
      {r.tool === "run_command" && <div data-a="note" style={{ ...row(9), padding: "9px 12px", borderRadius: 7, background: c.surface, boxShadow: `inset 0 0 0 1px ${c.line}`, fontWeight: 550 }}><Icon name="info" size={17} />The command runs with your permissions.</div>}
      {r.tool === "ast_grammar_install" && (
        <>
          {text(`Download the ${r.language} grammar (a WebAssembly module)`, "what")}
          {text("From the pinned stencil-hq/wasm-grammars release; the module is verified against its pinned SHA-256 before it is used.", "source")}
          {text("No project data is sent.", "nodata")}
        </>
      )}
      {r.tool === "debug_breakpoint_add" && <>{text(`Set a breakpoint at ${r.path}:${r.line}`, "what")}<Facts theme={theme} facts={[{ label: "Workspace root index", value: "0" }]} /></>}
      <Disclosure theme={theme}>{recorded(principal === PRINCIPAL.practice ? "Practice client" : "Claude", r.tool).find((x) => x.startsWith("Gateway details")) ?? "Gateway details"}</Disclosure>
      <Scope theme={theme} text="Allow once applies only to this request. Denying it leaves the workspace unchanged." />
    </Page>
  );
};
