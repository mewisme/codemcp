import { themes, type ThemeName } from "../../lib/design";
import { Button, Menu, Select } from "../vscode/controls";
import { AuthHead } from "./Authentication";
import { Heading, PageDialog, Row, Status, text } from "./kit";

export interface Token { name: string; scopes: string; route: string; left: string; status: "active" | "revoked"; used?: string }

/** Access → Authentication → Bearer tokens. `menu` opens the more menu of the first token. Anchors: `create`, `token1`, `token1-status`, `token1-used`, `token1-edit`, `token1-more`, `token1-revoke`. */
export const Tokens = ({ theme, tokens, menu, clients = 1 }: { theme: ThemeName; tokens: Token[]; menu?: boolean; clients?: number }) => {
  const c = themes[theme];
  return (
    <>
      <AuthHead theme={theme} current="Bearer tokens" clients={clients} />
      <Heading theme={theme}>Tokens by application</Heading>
      <div style={{ ...text.small, color: c.text2 }}>Each token has its own permissions and expiry. The full value is shown only once, when it is created.</div>
      <div style={{ display: "flex", justifyContent: "space-between", margin: "12px 0 8px" }}><Select theme={theme} value="All statuses" w={140} /><Button a="create" theme={theme} look="primary" icon="add" label="Create token" /></div>
      {tokens.length === 0 && <Row theme={theme} first icon="key" title="No tokens yet" detail="Create one per application so each can be limited and revoked on its own." />}
      {tokens.map((k, i) => (
        <div key={i} style={{ position: "relative" }}>
          <Row a={`token${i + 1}`} theme={theme} first={i === 0} icon="key" title={k.name} detail={<>{k.scopes} · {k.route} · {k.status === "active" ? `${k.left} left` : "no longer accepted"}<br /><span data-a={`token${i + 1}-used`}>{k.used ?? "Never used"}</span></>}>
            <Status a={`token${i + 1}-status`} theme={theme} tone={k.status === "active" ? "ok" : "neutral"} icon={k.status === "active" ? "pass" : "circle-slash"} label={k.status === "active" ? "Active" : "Revoked"} />
            {k.status === "active" ? <><Button a={`token${i + 1}-edit`} theme={theme} icon="edit" label="Edit" /><Button a={`token${i + 1}-more`} theme={theme} label="" icon="ellipsis" /></> : <Button theme={theme} look="danger" icon="trash" label="Delete" />}
          </Row>
          {menu && i === 0 && <div style={{ position: "absolute", right: 10, top: 52, width: 150, zIndex: 2 }}><Menu theme={theme} items={[{ a: "token1-revoke", label: "Revoke", icon: "circle-slash", danger: true }]} /></div>}
        </div>
      ))}
      <Heading theme={theme}>Compatibility with older clients</Heading>
      <Row theme={theme} first icon="lock" title="System token" detail="Managed by the gateway · rotates on restart · Never used"><Status theme={theme} tone="warn" icon="warning" label="Accepted" /></Row>
    </>
  );
};

/** The question after Revoke on a token. */
export const RevokeTokenDialog = ({ theme, at, until, name = "Desktop client" }: { theme: ThemeName; at: number; until?: number; name?: string }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="warning" tone="error" title={`Revoke ${name}?`} danger confirm="Revoke token" lines={["The token stops working at once and its open sessions end. This cannot be undone. Audit history is kept."]} />
);
