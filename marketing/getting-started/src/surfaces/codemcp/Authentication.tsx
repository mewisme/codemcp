import { themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { Button, Switch } from "../vscode/controls";
import { Facts, Head, Heading, PageDialog, Row, Status, Tabs, text } from "./kit";

export const AUTH_TABS = ["Sign-in", "Bearer tokens", "Requests", "Authorized clients", "Client IDs"];

/** Title and tabs of the Authentication pages. Tab anchors: `tab-sign-in`, `tab-bearer-tokens`, `tab-authorized-clients`. */
export const AuthHead = ({ theme, current, clients }: { theme: ThemeName; current: string; clients: number }) => (
  <><Head theme={theme} title="Authentication" /><Tabs theme={theme} items={AUTH_TABS} current={current} count={{ tab: "Authorized clients", n: clients }} /></>
);

/**
 * Access → Authentication → Sign-in. `oauth` is where the switch stands, `saved` what is in force: while they differ, Save changes is lit.
 * With `saved` and an `address` (host name only) the section "OAuth: Ready" gives the MCP URL.
 * Anchors: `oauth` (switch), `oauth-row`, `save`, `applies`, `oauth-ready`, `url`, `copy`.
 */
export const Authentication = ({ theme, oauth, saved, address, clients = 0, copied }: { theme: ThemeName; oauth: boolean; saved: boolean; address?: string; clients?: number; copied?: boolean }) => {
  const c = themes[theme], dirty = oauth !== saved;
  return (
    <>
      <AuthHead theme={theme} current="Sign-in" clients={clients} />
      <Heading theme={theme}>Sign-in methods</Heading>
      <Row theme={theme} first tight title="Require authentication" detail="Off is allowed only on loopback with no remote access."><Switch theme={theme} on /></Row>
      <Heading theme={theme}>Accepted methods</Heading>
      <Row a="oauth-row" theme={theme} first tight title="OAuth" detail="A client that needs to sign in starts the approval flow."><Switch a="oauth" theme={theme} on={oauth} /></Row>
      <Row theme={theme} tight title="Bearer token" detail="Accepts CodeMCP tokens granted for that connection."><Switch theme={theme} on /></Row>
      <Row theme={theme} tight title="Applies to compatible connections"><Status a="applies" theme={theme} tone="neutral" icon="pass" label={oauth ? "OAuth + Bearer token" : "Bearer token"} /></Row>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 10px 0" }}>
        <span style={{ flex: 1, ...text.small, color: c.text3 }}>{dirty ? "Unsaved changes" : ""}</span>
        <Button theme={theme} label="Cancel" look="quiet" disabled={!dirty} /><Button a="save" theme={theme} label="Save changes" look="primary" disabled={!dirty} />
      </div>
      {saved && address && (
        <>
          <Heading theme={theme} aside={<Button theme={theme} look="link" icon="arrow-right" label="Connection settings" />}>OAuth: Ready</Heading>
          <div data-a="oauth-ready">
            <Facts theme={theme} items={[
              { k: "Public HTTPS address", v: `https://${address}`, mono: true },
              { k: "MCP URL (give this to the client)", v: `https://${address}/mcp`, a: "url", mono: true },
              { k: "Permissions offered", v: "Read, Write, Execute (high risk), Network, Control (high risk)" },
            ]} />
          </div>
          <div style={{ display: "flex", gap: 10, marginTop: 8 }}><Button a="copy" theme={theme} look="primary" icon={copied ? "check" : "copy"} label="Copy MCP URL" /><Button theme={theme} icon="beaker" label="Run discovery check" /></div>
        </>
      )}
    </>
  );
};

/** The question after Save changes. `sessions` is the number of signed-in OAuth clients that end when OAuth goes off. `brief` leaves only the question. Anchors: `cancel`, `confirm`; the lines are `line1`... */
export const ApplyDialog = ({ theme, at, until, turn, sessions = 0, brief }: { theme: ThemeName; at: number; until?: number; turn: "on" | "off"; sessions?: number; brief?: boolean }) => (
  <PageDialog
    theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="info" title="Apply the authentication change?" confirm="Apply"
    lines={brief ? [] : turn === "on"
      ? ["After the change: OAuth address: OAuth", "No connected session will end.", "Turning OAuth on starts a temporary Quick Tunnel with a public address."]
      : [sessions > 0 ? `Connected sessions that will end: ${sessions} OAuth, 0 Bearer token, 0 without authentication.` : "No connected session will end."]}
  />
);

export interface Client { name: string; scopes: string; status: "active" | "revoked"; identity?: string; used?: string }

/** Access → Authentication → Authorized clients. Anchors per client, by its place in the list: `client1`, `client1-scopes`, `client1-status`, `revoke1` (then Delete). */
export const Clients = ({ theme, clients }: { theme: ThemeName; clients: Client[] }) => {
  const c = themes[theme], active = clients.filter((x) => x.status === "active").length;
  return (
    <>
      <AuthHead theme={theme} current="Authorized clients" clients={active} />
      <Heading theme={theme}>Authorized clients</Heading>
      {clients.map((x, i) => (
        <Row key={i} a={`client${i + 1}`} theme={theme} icon="account" title={x.name} first={i === 0} detail={(
          <>{x.identity ?? "Unverified (dynamic registration)"} · <b data-a={`client${i + 1}-scopes`} style={{ fontWeight: 600, color: c.text }}>{x.scopes}</b><br />Last used: {x.used ?? "just now"} · Expires: in 29 d · Workspace: Active workspace</>
        )}>
          <Status a={`client${i + 1}-status`} theme={theme} tone={x.status === "active" ? "ok" : "neutral"} icon={x.status === "active" ? "pass" : "circle-slash"} label={x.status === "active" ? "Active" : "Revoked"} />
          <Button a={`revoke${i + 1}`} theme={theme} look="danger" icon={x.status === "active" ? "circle-slash" : "trash"} label={x.status === "active" ? "Revoke" : "Delete"} />
        </Row>
      ))}
      <div style={{ display: "flex", alignItems: "center", gap: 7, marginTop: 14, opacity: active === 0 ? 0.45 : 1, ...text.heading, color: c.danger }}><Icon name="trash" size={15} />Revoke all</div>
    </>
  );
};

/** The question after Revoke on a client. */
export const RevokeClientDialog = ({ theme, at, until, name = "Claude" }: { theme: ThemeName; at: number; until?: number; name?: string }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="warning" tone="error" title={`Revoke ${name}?`} confirm="Revoke client" danger
    lines={[`${name} stops working immediately and its tokens are refused.`, "To use it again the client must run its connect flow and you approve it once more."]} />
);
