import { font, themes, type ThemeName } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";
import { Answer, Disclosure, Facts, isSent, Page, row, Scope, Waiting } from "./parts";

export type ScopeName = "read" | "write" | "execute" | "network" | "control";
export const SCOPES: { scope: ScopeName; word: string; help: string; high?: boolean }[] = [
  { scope: "read", word: "Read", help: "Read and search files, Git state and diagnostics." },
  { scope: "write", word: "Write", help: "Edit, create, rename or delete files; commit." },
  { scope: "execute", word: "Execute", help: "Run commands, tests and debug sessions.", high: true },
  { scope: "network", word: "Network", help: "Use the web and the browser." },
  { scope: "control", word: "Control", help: "Change CodeMCP's own state, such as starting subagent runs.", high: true },
];

export interface ConsentProps {
  theme: ThemeName;
  client?: string;
  /** The code that must match the one in the browser. */
  code: string;
  redirect?: string;
  workspace?: string;
  resource?: string;
  startedAt?: string;
  /** What the client asked for: ticked when the page opens. Control never is. */
  requested?: ScopeName[];
  /** What is ticked now. With `control` in it every box is ticked and the other four are locked, as in the product. */
  picked: ScopeName[];
  openedAt: number;
  decidedAt?: number;
  scroll?: number;
}

const Tick = ({ a, theme, on, locked }: { a: string; theme: ThemeName; on: boolean; locked: boolean }) => {
  const c = themes[theme];
  const touch = useTouch(locked ? undefined : a);
  return (
    <span data-a={a} style={{ width: 16, height: 16, marginTop: 2, flex: "none", borderRadius: 4, display: "grid", placeItems: "center", background: on ? c.fill : touch.hover ? c.raised : c.elevated, boxShadow: on ? "none" : `inset 0 0 0 ${touch.hover ? 1.5 : 1}px ${touch.hover ? c.text2 : c.text3}`, opacity: locked ? 0.55 : 1, transform: `scale(${touch.down ? 0.9 : 1})` }}>
      {on && <Icon name="check" size={13} color={c.onFill} />}
    </span>
  );
};

/** The page on which a new OAuth client gets its permissions. Anchors of a row: `read` (row), `readBox` (box), `readWord`. */
export const ConsentPage = ({
  theme, client = "Claude", code, redirect = "https://claude.ai/api/mcp/auth_callback", workspace = "task-board", resource = "https://calm-river-demo.trycloudflare.com/mcp",
  startedAt = "6:53:53 PM", requested = ["read"], picked, openedAt, decidedAt, scroll,
}: ConsentProps) => {
  const sent = isSent(useT(), decidedAt);
  const c = themes[theme];
  const all = picked.includes("control");
  const rows = SCOPES.filter((s) => all || picked.includes(s.scope));
  const extra = rows.filter((s) => !requested.includes(s.scope));
  const names = (list: typeof rows) => list.map((s) => s.word).join(", ");
  return (
    <Page theme={theme} name="CodeMCP" workspace={workspace} title={`${client} wants to connect to this workspace`} titleAnchor="client" sent={sent} scroll={scroll}
      lead="This allows an MCP client to use CodeMCP tools in this workspace. It does not sign you in to any website."
      footer={
        <div style={{ ...row(16), justifyContent: "space-between" }}>
          <div>
            <div data-a="willGrant" style={{ width: "fit-content", fontWeight: 600 }}>{rows.length ? `Will grant: ${names(rows)}` : "Nothing selected"}</div>
            {extra.length > 0 && <div data-a="beyond" style={{ color: c.warning }}>Added beyond the client's request: {names(extra)}</div>}
            <Waiting theme={theme} note="Nothing granted yet" openedAt={openedAt} seconds={120} />
          </div>
          <div data-a="answers" style={row(8)}>
            <Answer a="deny" theme={theme} look="danger" disabled={sent} focus>Deny</Answer>
            <Answer a="approve" theme={theme} look="main" disabled={sent || rows.length === 0}>Approve</Answer>
          </div>
        </div>
      }>
      <div data-a="codeBox" style={{ ...row(16), justifyContent: "space-between", padding: "9px 14px 9px 13px", borderRadius: 6, boxShadow: `inset 0 0 0 1px ${c.lineStrong}, inset 4px 0 0 ${c.fill}` }}>
        <div>
          <div style={{ ...row(6), fontWeight: 600 }}><Icon name="shield" size={16} />Compare the code in your browser</div>
          <div style={{ marginTop: 2, color: c.text2 }}>Approve only if you just started this connection and the two codes match. Otherwise deny.</div>
        </div>
        <span data-a="code" style={{ font: `700 25px/32px ${font.mono}`, letterSpacing: "0.07em", whiteSpace: "nowrap" }}>{code}</span>
      </div>
      <div data-a="identity">
        <Facts theme={theme} facts={[
          { label: "Client", value: client }, { label: "Who it says it is", value: "Unverified (dynamic registration). Anyone can register under any name: check the redirect address below." },
          { label: "Request came from", value: "Not reported" }, { label: "Started at", value: startedAt },
          { a: "redirect", label: "Redirect address", value: redirect, strong: true }, { a: "host", label: "Redirect host", value: new URL(redirect).host, strong: true },
          { a: "inWorkspace", label: "Workspace", value: `${workspace} — local` }, { a: "resource", label: "MCP resource", value: resource },
        ]} />
      </div>
      <div data-a="permissions" style={{ position: "relative", marginTop: 8, padding: "13px 13px 9px", borderRadius: 8, boxShadow: `inset 0 0 0 1px ${c.lineStrong}` }}>
        <span style={{ position: "absolute", left: 10, top: -10, padding: "0 6px", background: c.bg, fontWeight: 600 }}>Permissions to grant</span>
        {SCOPES.map((s, i) => {
          const on = all || picked.includes(s.scope), locked = sent || (all && s.scope !== "control");
          return (
            <div key={s.scope} data-a={s.scope} style={{ ...row(10), alignItems: "flex-start", minHeight: 33, padding: "6px 0", boxSizing: "border-box", borderTop: i ? `1px solid ${c.line}` : undefined }}>
              <Tick a={`${s.scope}Box`} theme={theme} on={on} locked={locked} />
              <span style={{ opacity: locked && !sent ? 0.62 : 1 }}>
                <b data-a={`${s.scope}Word`} style={{ fontWeight: 650 }}>{s.word}</b>
                {s.high && <span style={{ margin: "0 3px 0 6px", padding: "1px 6px 2px", borderRadius: 5, fontSize: 11, color: c.warning, boxShadow: `inset 0 0 0 1px ${c.lineStrong}` }}>High risk</span>}
                {" — "}{s.help}
                <span style={{ marginLeft: 4, whiteSpace: "nowrap", color: requested.includes(s.scope) ? c.text2 : c.warning }}>{requested.includes(s.scope) ? "Asked for by the client" : "Additional"}{s.scope === "control" && " · Full access"}</span>
              </span>
            </div>
          );
        })}
        <div data-a="hint" style={{ marginTop: 4, color: c.text2 }}>Tick what this client may do. Control selects every permission and locks the other boxes; clearing it restores your own selection.</div>
      </div>
      <Disclosure theme={theme}>Registration details and client ID</Disclosure>
      <Scope theme={theme} />
    </Page>
  );
};
