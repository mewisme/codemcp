import type { ReactNode } from "react";
import { font, themes, type ThemeName } from "../../lib/design";
import { Button, Checkbox, Field, Menu, Select } from "../vscode/controls";
import { PageDialog, text } from "./kit";

const Form = ({ theme, crumb, title, footnote, dirty, children, dialog, action, actionAnchor }: { theme: ThemeName; crumb: string; title: string; footnote: string; dirty: boolean; children: ReactNode; dialog?: ReactNode; action: string; actionAnchor: string }) => {
  const c = themes[theme];
  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", background: c.bg, color: c.text }}>
      <div style={{ padding: "16px 34px 14px", display: "flex", alignItems: "flex-end", borderBottom: `1px solid ${c.line}` }}>
        <div style={{ flex: 1 }}><div style={{ ...text.small, color: c.text3 }}>{crumb}</div><div data-a="form-title" style={{ ...text.title, fontSize: 18 }}>{title}</div></div>
        {dirty && <span style={{ ...text.small, color: c.warning, margin: "0 12px 6px 0" }}>Not applied</span>}<Button theme={theme} label="Close" />
      </div>
      <div style={{ padding: "18px 34px" }}>{children}</div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 56, boxSizing: "border-box", padding: "0 34px", display: "flex", alignItems: "center", gap: 10, background: c.bg, borderTop: `1px solid ${c.line}` }}>
        <span data-a="footnote" style={{ flex: 1, ...text.small, color: c.text3 }}>{footnote}</span>
        {dirty && <Button theme={theme} label="Discard changes" />}<Button a={actionAnchor} theme={theme} look="primary" label={action} disabled={!dirty} />
      </div>
      {dialog}
    </div>
  );
};

const Card = ({ theme, title, children, a }: { theme: ThemeName; title: string; children: ReactNode; a?: string }) => (
  <div data-a={a} style={{ boxSizing: "border-box", padding: "14px 16px 16px", borderRadius: 9, boxShadow: `inset 0 0 0 1px ${themes[theme].line}` }}><div style={{ ...text.row, marginBottom: 10 }}>{title}</div>{children}</div>
);
const Label = ({ children }: { children: string }) => <div style={{ font: `600 13px/19px ${font.ui}`, margin: "0 0 5px" }}>{children}</div>;
const Help = ({ theme, children }: { theme: ThemeName; children: string }) => <div style={{ ...text.small, color: themes[theme].text3, marginTop: 6 }}>{children}</div>;

/**
 * The editor tab "Cloudflare Named". `menu` opens the list under "Who may call"; `dialog` takes `ReviewNamed`.
 * Anchors: `form-token`, `form-set-token`, `hostname`, `who`, `who-access`, `who-oauth`, `review`.
 */
export const NamedForm = ({ theme, token, hostname, focus, who, menu, saved, dialog }: { theme: ThemeName; token: boolean; hostname: string; focus?: boolean; who: "access" | "oauth"; menu?: boolean; saved?: boolean; dialog?: ReactNode }) => {
  const c = themes[theme], dirty = !saved && (hostname !== "" || who === "oauth");
  return (
    <Form theme={theme} crumb="Connections / Configuration" title="Cloudflare Named" dirty={dirty} footnote="The tunnel is off. Saving does not turn it on." action={who === "oauth" ? "Review changes" : "Save"} actionAnchor="review" dialog={dialog}>
      <div data-a="form-token" style={{ display: "flex", alignItems: "center", marginBottom: 14 }}>
        <div style={{ flex: 1 }}><div style={text.row}>Tunnel token</div><div style={{ ...text.small, color: c.text3 }}>{token ? "Stored, never shown. Updating it takes effect at once." : "Not stored. It is set on its own and takes effect at once."}</div></div>
        <Button a="form-set-token" theme={theme} label={token ? "Update" : "Set token"} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, alignItems: "start" }}>
        <Card theme={theme} title="Tunnel">
          <Label>Public hostname</Label><Field a="hostname" theme={theme} value={hostname} placeholder="mcp.example.com" focus={focus === true} />
          <Help theme={theme}>Add a public hostname route for this tunnel in the Cloudflare Dashboard with exactly this hostname.</Help>
          <div style={{ height: 14 }} /><Label>Who may call</Label>
          <div style={{ position: "relative" }}>
            <Select a="who" theme={theme} value={who === "oauth" ? "OAuth" : "Cloudflare Access"} w={190} />
            {menu && <div style={{ position: "absolute", left: 0, top: 34, width: 190, zIndex: 2 }}><Menu theme={theme} items={[{ a: "who-access", label: "Cloudflare Access", checked: who === "access" }, { a: "who-oauth", label: "OAuth", checked: who === "oauth" }]} /></div>}
          </div>
          <Help theme={theme}>OAuth: the OAuth sign-in served by CodeMCP (needs OAuth on and the same hostname as its public URL).</Help>
          {who === "access" && <><div style={{ height: 12 }} /><Label>Access team domain</Label><Field theme={theme} value="" placeholder="team.cloudflareaccess.com" /></>}
        </Card>
        <Card theme={theme} title="Access policy">
          {who === "access" && <><Label>Allowed callers</Label><Field theme={theme} value="" /><Help theme={theme}>One entry per line.</Help><div style={{ height: 14 }} /></>}
          <Label>Allowed browser origins</Label><Field theme={theme} value="" /><Help theme={theme}>One entry per line.</Help>
        </Card>
      </div>
    </Form>
  );
};

/** Review changes of the Named form. */
export const ReviewNamed = ({ theme, at, until }: { theme: ThemeName; at: number; until?: number }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="shield" title="Review changes" cancel="Back" confirm="Apply changes" lines={["This changes how callers are verified.", "The tunnel token and the sign-in methods are not changed."]}>
    <Compare theme={theme} rows={[["Public hostname", "Not set", "mcp.example.com"], ["Who may call", "Cloudflare Access", "OAuth"]]} />
  </PageDialog>
);

const Compare = ({ theme, rows }: { theme: ThemeName; rows: [string, string, string][] }) => {
  const c = themes[theme];
  return (
    <div style={{ marginTop: 14, display: "grid", gridTemplateColumns: "auto auto auto", font: `450 13px/19px ${font.ui}`, rowGap: 7, columnGap: 18 }}>
      {["Property", "In use", "Proposed"].map((h) => <span key={h} style={{ ...text.heading, color: c.text3 }}>{h}</span>)}
      {rows.flatMap(([k, a, b]) => [<span key={k}>{k}</span>, <span key={`${k}a`} style={{ color: c.text3 }}>{a}</span>, <span key={`${k}b`} style={{ fontWeight: 620 }}>{b}</span>])}
    </div>
  );
};

export type Scope = "Read" | "Write" | "Execute" | "Network" | "Control";
export type Route = "Local" | "Quick Tunnel" | "Cloudflare Named Tunnel";

/**
 * The editor tab "Create Bearer token", or with `edit` the one that changes an existing token. `dialog` takes `ReviewToken` or `TokenReveal`.
 * Anchors: `name`, `expiry`, `connections`, `requested`, `effective`, `scope-read`..., `conn-local`, `conn-quick`, `conn-named`, `review`.
 */
export const TokenForm = ({ theme, name, focus, expiry = "24 hours", routes = ["Local"], scopes = ["Read"], edit, dialog }: { theme: ThemeName; name: string; edit?: boolean; focus?: boolean; expiry?: "24 hours" | "7 days" | "30 days"; routes?: Route[]; scopes?: Scope[]; dialog?: ReactNode }) => {
  const c = themes[theme];
  return (
    <Form theme={theme} crumb="Authentication / Bearer tokens" title={edit ? `Edit token “${name}”` : "Create Bearer token"} dirty={name !== ""} footnote={edit ? "" : "No token has been created yet."} action={edit ? "Save changes" : "Review permissions"} actionAnchor="review" dialog={dialog}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1.15fr", gap: 16 }}>
        <Card theme={theme} title="Details">
          <Label>Application name</Label><Field a="name" theme={theme} value={name} focus={focus === true} />
          <div style={{ height: 14 }} /><Label>Expires after</Label><Select a="expiry" theme={theme} value={expiry} w={150} />
        </Card>
        <Card a="connections" theme={theme} title="Connection">
          <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
            {([["Local", "conn-local"], ["Quick Tunnel", "conn-quick"], ["Cloudflare Named Tunnel", "conn-named"]] as const).map(([r, a]) => <Checkbox key={r} a={a} theme={theme} on={routes.includes(r)} label={r} />)}
          </div>
          <Help theme={theme}>Named Tunnel access is its own grant. Quick Tunnel tokens never get it.</Help>
        </Card>
        <Card a="requested" theme={theme} title="Requested permissions">
          <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
            {(["Read", "Write", "Execute", "Network", "Control"] as const).map((s) => (
              <Checkbox key={s} a={`scope-${s.toLowerCase()}`} theme={theme} on={scopes.includes(s)} label={<>{s}{(s === "Execute" || s === "Control") && <span style={{ color: c.warning, marginLeft: 8 }}>High risk</span>}{s !== "Read" && <span style={{ color: c.text3, marginLeft: 8 }}>asks for approval</span>}</>} />
            ))}
          </div>
        </Card>
      </div>
      <div style={{ height: 16 }} />
      <Card a="effective" theme={theme} title="Effective permissions">
        {routes.map((r) => <div key={r} style={{ display: "flex", justifyContent: "space-between", font: `500 13px/22px ${font.ui}` }}><span>{r}</span><b style={{ fontWeight: 640 }}>{r === "Quick Tunnel" ? "Read" : scopes.join(", ")}</b></div>)}
        <Help theme={theme}>A token is always limited by its connection and the workspace policy.</Help>
      </Card>
    </Form>
  );
};

/** Review permissions of a new token. */
export const ReviewToken = ({ theme, at, until, name = "Desktop client", route = "Local", scopes = "Read", scrim = true }: { theme: ThemeName; at: number; until?: number; name?: string; route?: Route; scopes?: string; scrim?: boolean }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="shield" title="Create this token?" cancel="Back" confirm="Create token" scrim={scrim} lines={["The secret is shown only once, right after the token is created."]}>
    <Compare theme={theme} rows={[["Application name", "none", name], ["Connections", "none", route], ["Requested permissions", "none", scopes], ["Expires", "none", "24 hours"]]} />
  </PageDialog>
);

/** The secret, once. Anchors: `secret`, `copy-secret`; its only button is `confirm` (Close). */
export const TokenReveal = ({ theme, at, until, name = "Desktop client", value = "cmcp_EXAMPLE_not_a_real_token", copied, scrim = true }: { theme: ThemeName; at: number; until?: number; name?: string; value?: string; copied?: boolean; scrim?: boolean }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="key" tone="warn" title={`Token “${name}” created`} cancel={null} confirm="Close" scrim={scrim} lines={["Copy it now. It will not be shown again."]}>
    <div style={{ marginTop: 14 }}><Label>Bearer token</Label><div style={{ display: "flex", gap: 9 }}><div style={{ flex: 1 }}><Field a="secret" theme={theme} value={value} /></div><Button a="copy-secret" theme={theme} icon={copied ? "check" : "copy"} label={copied ? "Copied" : "Copy"} /></div></div>
  </PageDialog>
);
