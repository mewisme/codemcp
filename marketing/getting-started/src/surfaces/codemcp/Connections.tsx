import { font, themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";
import { Button, Field, Switch } from "../vscode/controls";
import { Facts, Head, Heading, mono, PageDialog, Row, StateCard, Status, Tabs, text, type StatusTone } from "./kit";

/** What the Cloudflare dashboard asks for as the service of the route. */
export const SERVICE_URL = "http://127.0.0.1:53138";

const TABS = ["Overview", "OpenAI", "Cloudflare Named", "Cloudflare Quick", "Local MCP"];

const ConnHead = ({ theme, current }: { theme: ThemeName; current?: string }) => (
  <><Head theme={theme} title="Connections" aside={<Button theme={theme} icon="key" label="Authentication" />} />{current && <Tabs theme={theme} items={TABS} current={current} />}</>
);

/** Access → Connections. `ready` names the channels that stand. Anchors: `row-local`, `row-openai`, `row-named`, `row-quick`, `row-oauth`, and `start` on Cloudflare Quick. */
export const Connections = ({ theme, ready = [], address = "calm-river-demo.trycloudflare.com" }: { theme: ThemeName; ready?: ("openai" | "named" | "quick" | "oauth" | "local")[]; address?: string }) => {
  const c = themes[theme], n = ready.filter((r) => r !== "local").length;
  const on = (id: (typeof ready)[number], word: string, off: string, offIcon = "circle-large-outline") => ready.includes(id)
    ? <Status theme={theme} tone="ok" icon="pass" label={word} /> : <Status theme={theme} tone="neutral" icon={offIcon} label={off} />;
  const more = <Icon name="chevron-right" size={15} color={c.text3} />;
  return (
    <>
      <ConnHead theme={theme} />
      <div style={{ marginTop: 6, ...text.small, color: c.text2 }}>Local access is {ready.includes("local") ? "on" : "off"}. {n === 0 ? "No remote connection is ready." : `${n} remote connection${n > 1 ? "s are" : " is"} ready.`}</div>
      <Heading theme={theme}>Connection channels</Heading>
      <Row a="row-local" theme={theme} first icon="terminal" title="Local MCP" detail={ready.includes("local") ? "http://127.0.0.1:52114/mcp" : "No listening socket and no token. Turn it on for local MCP clients."}>{on("local", "Ready", "Off")}<Button theme={theme} icon={ready.includes("local") ? "copy" : "play"} label={ready.includes("local") ? "Copy URL" : "Turn on"} />{more}</Row>
      <Row a="row-openai" theme={theme} icon="cloud" title="OpenAI" detail={ready.includes("openai") ? "0 running, 0 answered" : "no tunnel ID or API key"}>{on("openai", "Connected", "Not set up", "settings-gear")}{more}</Row>
      <Row a="row-named" theme={theme} icon="cloud" title="Cloudflare Named" detail={ready.includes("named") ? "https://mcp.example.com/mcp" : "no tunnel token"}>{on("named", "Ready", "Not set up", "settings-gear")}<Button theme={theme} icon="copy" label="Copy URL" disabled={!ready.includes("named")} />{more}</Row>
      <Row a="row-quick" theme={theme} icon="cloud" title="Cloudflare Quick" detail={ready.includes("quick") ? "https://soft-lake-demo.trycloudflare.com/mcp" : "not running"}>{on("quick", "Running (public URL)", "Off")}<Button a="start" theme={theme} icon={ready.includes("quick") ? "copy" : "play"} label={ready.includes("quick") ? "Copy URL" : "Start"} />{more}</Row>
      {ready.includes("oauth") && <Row a="row-oauth" theme={theme} icon="cloud" title="OAuth Quick session" detail={`https://${address}/mcp`}>{on("oauth", "Ready", "Off")}<Button theme={theme} icon="copy" label="Copy URL" />{more}</Row>}
      <Heading theme={theme}>Access</Heading>
      <Row a="row-methods" theme={theme} first icon="shield" title="Authentication methods" detail="OAuth and separate tokens per app."><Button theme={theme} look="link" icon="arrow-right" label="Manage" /></Row>
    </>
  );
};

/**
 * Access → Connections → OpenAI. `state`: nothing set up, connecting, or connected. The tunnel ID and the key are asked in `AskDialog`s after Set up tunnel.
 * Anchors: `openai-state`, `tunnel-id`, `key-state`, `connection`, `openai-switch`, `setup`, `outbound`.
 */
export const OpenAiTunnel = ({ theme, state, tunnel = "tunnel_example_7f3a" }: { theme: ThemeName; state: "none" | "connecting" | "connected"; tunnel?: string }) => {
  const c = themes[theme], set = state !== "none", up = state === "connected";
  return (
    <>
      <ConnHead theme={theme} current="OpenAI" />
      <StateCard a="openai-state" theme={theme} tone={up ? "ok" : "neutral"} icon={up ? "pass" : set ? "sync" : "settings-gear"} title={`OpenAI: ${up ? "Connected" : set ? "Connecting…" : "Not set up"}`} detail={set ? "0 running, 0 answered" : "no tunnel ID or API key"} />
      <Facts theme={theme} items={[
        { k: "Tunnel ID", v: set ? tunnel : "Not set", a: "tunnel-id", mono: set }, { k: "API key", v: set ? "Stored (never shown)" : "Not stored", a: "key-state" },
        { k: "Connection", v: up ? "Connected" : set ? "Connecting…" : "Off", a: "connection" },
      ]} />
      <Heading theme={theme}>OpenAI Secure MCP Tunnel</Heading>
      <div data-a="outbound" style={{ ...text.small, color: c.text2 }}>An outbound connection from this machine's gateway to your tunnel. Nothing listens for inbound connections. OAuth is not needed.</div>
      <div style={{ marginTop: 10, borderRadius: 9, boxShadow: `inset 0 0 0 1px ${c.line}` }}>
        <Row theme={theme} first title="Connect the OpenAI Secure MCP Tunnel"><Switch a="openai-switch" theme={theme} on={set} /></Row>
        <Row theme={theme} title="Tunnel ID"><Field theme={theme} value={set ? tunnel : ""} placeholder="tunnel id" w={300} /></Row>
      </div>
      <Row theme={theme} first icon="key" title="API key" detail="Asked in a masked dialog and kept in the editor's secret storage.">
        {set ? <><Button theme={theme} icon="key" label="Update" /><Button theme={theme} icon="trash" label="Delete" look="danger" /></> : <Button a="setup" theme={theme} icon="key" label="Set up tunnel" />}
      </Row>
      <div style={{ display: "flex", gap: 10, padding: "2px 10px" }}><Button theme={theme} icon="beaker" label="Test connection" disabled={!up} /><Button theme={theme} icon="debug-restart" label="Reconnect" disabled={!up} /></div>
    </>
  );
};

/** What a dialog of CodeMCP asks for. `typed` is the text in the field now; `masked` shows dots. Anchors: `dialog`, `field`, `cancel`, `confirm`. */
export const AskDialog = ({ theme, at, until, ask, typed, scrim = true }: { theme: ThemeName; at: number; until?: number; ask: "tunnel-id" | "tunnel-key" | "named-token"; typed: string; scrim?: boolean }) => {
  const [title, lines] = ({
    "tunnel-id": ["CodeMCP: OpenAI tunnel ID", ["The tunnel ID from your OpenAI Secure MCP Tunnel setup"]],
    "tunnel-key": ["CodeMCP: OpenAI tunnel API key", ["Stored in the editor's secret storage.", "It is never written to settings, files or logs."]],
    "named-token": ["CodeMCP: Cloudflare Named Tunnel token", ["Stored in the editor's secret storage.", "It is never written to settings, files or logs."]],
  } satisfies Record<typeof ask, [string, string[]]>)[ask];
  return (
    <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} title={title} lines={lines} confirm="OK" scrim={scrim}>
      <div style={{ marginTop: 14 }}><Field a="field" theme={theme} value={typed} focus masked={ask !== "tunnel-id"} /></div>
    </PageDialog>
  );
};

/**
 * Access → Connections → Cloudflare Named. Technical details open once a hostname is saved and no route has arrived; they hold the Service URL.
 * `retrying` is a tunnel that lost Cloudflare and keeps trying. `details` shows the line Technical details, open or closed, with Reconnect inside.
 * Anchors: `details`, `reconnect`, `named-state`, `named-url`, `named-copy`, `set-token`, `named-switch`, `named-config`, `edit`, `route`, `service`, `service-copy`, `named-auth`.
 */
export const CloudflareNamed = ({ theme, token, hostname, on, route, copied, retrying = false, details }: {
  theme: ThemeName; token: boolean; hostname?: string; on: boolean; route: boolean; copied?: boolean; retrying?: boolean; details?: "closed" | "open";
}) => {
  const ready = token && on && route && !retrying;
  const [tone, icon, label]: [StatusTone, string, string] = ready ? ["ok", "pass", "Ready"] : retrying ? ["warn", "sync", "Reconnecting…"] : on ? ["warn", "clock", "Waiting for route"] : token && hostname ? ["neutral", "circle-large-outline", "Off"] : ["neutral", "settings-gear", "Not set up"];
  return (
    <>
      <ConnHead theme={theme} current="Cloudflare Named" />
      <StateCard theme={theme} tone={tone} icon={ready ? "pass" : "cloud"} title="Cloudflare Named" detail={!token ? "no tunnel token" : hostname ? `https://${hostname}/mcp` : "no hostname"} detailAnchor="named-url">
        <Status a="named-state" theme={theme} tone={tone} icon={icon} label={label} turning={retrying} /><Button a="named-copy" theme={theme} icon={copied ? "check" : "copy"} label="Copy URL" disabled={!ready} />
      </StateCard>
      <Heading theme={theme}>Tunnel</Heading>
      <Row theme={theme} first tight icon="key" title="Tunnel token" detail="Used to connect to Cloudflare. It is not an MCP client token.">
        {token ? <><Button theme={theme} icon="key" label="Update" /><Button theme={theme} icon="trash" label="Delete" look="danger" /></> : <Button a="set-token" theme={theme} icon="key" label="Set token" />}
      </Row>
      <Facts theme={theme} items={[
        { k: "Connector", v: ready ? "Registered with Cloudflare" : retrying ? "Connecting (retrying)" : on ? "Waiting for route" : "Not set up" }, { k: "Route configuration", v: route ? "Received" : "Not received yet", a: "route" },
      ]} />
      <Heading theme={theme}>Configuration</Heading>
      <Row theme={theme} first tight icon="plug" title="Connect the Cloudflare Named Tunnel" detail={on ? "On" : "Off"}><Switch a="named-switch" theme={theme} on={on} /></Row>
      <Row a="named-config" theme={theme} tight icon="settings-gear" title="Hostname and access policy" detail={hostname ? `${hostname} · OAuth` : "Not set · Cloudflare Access"}><Button a="edit" theme={theme} icon="edit" label="Edit" /></Row>
      {hostname && !route ? (
        <>
          <Heading theme={theme}>Technical details</Heading>
          <CopyLine theme={theme} a="service" label="Service URL for the Cloudflare Dashboard route" value={SERVICE_URL} />
          <CopyLine theme={theme} a="public-host" label="Public hostname" value={hostname} />
        </>
      ) : (
        <>
          <Heading theme={theme}>Access policy</Heading>
          <Row a="named-auth" theme={theme} first tight icon="shield" title="MCP authentication" detail={hostname ? "OAuth, or a Bearer token granted to Named." : "Cloudflare Access checks every caller."}><Button theme={theme} look="link" icon="arrow-right" label="Manage authentication" /></Row>
        </>
      )}
      {details && <Disclosure theme={theme} open={details === "open"} hostname={hostname ?? "none"} region={ready ? "fra03" : "Not connected"} on={on} />}
    </>
  );
};

const Disclosure = ({ theme, open, hostname, region, on }: { theme: ThemeName; open: boolean; hostname: string; region: string; on: boolean }) => {
  const c = themes[theme], { hover } = useTouch("details");
  return (
    <div style={{ marginTop: 16 }}>
      <span data-a="details" style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "4px 10px 4px 4px", borderRadius: 6, background: hover ? c.raised : undefined, ...text.row, color: c.text }}><Icon name={open ? "chevron-down" : "chevron-right"} size={16} />Technical details</span>
      {open && (
        <div style={{ paddingLeft: 10 }}>
          <Facts theme={theme} items={[{ k: "Cloudflare region", v: region }, { k: "Hostname the gateway is serving", v: hostname }]} />
          <Button a="reconnect" theme={theme} icon="debug-restart" label="Reconnect" disabled={!on} />
        </div>
      )}
    </div>
  );
};

const CopyLine = ({ theme, a, label, value }: { theme: ThemeName; a: string; label: string; value: string }) => {
  const c = themes[theme];
  return (
    <div data-a={a} style={{ display: "flex", alignItems: "center", gap: 14, padding: "4px 10px" }}>
      <span style={{ width: 300, ...text.small, color: c.text2 }}>{label}</span>
      <span style={{ flex: 1, padding: "5px 11px", borderRadius: 6, background: c.surface, ...mono, color: c.text }}>{value}</span>
      <Button a={`${a}-copy`} theme={theme} icon="copy" label="Copy" />
    </div>
  );
};

/** The question when the Named switch goes on. */
export const EnableNamedDialog = ({ theme, at, until }: { theme: ThemeName; at: number; until?: number }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="info" title="Enable the Cloudflare Named Tunnel?" lines={["A Cloudflare Named Tunnel publishes this machine's CodeMCP endpoint on your public hostname."]} confirm="Enable Named Tunnel" />
);

/**
 * Access → Connections → Cloudflare Quick. `running` shows the session with its temporary address.
 * Anchors: `quick-state`, `quick-start`, `quick-copy`, `quick-warning`, `quick-address`, `quick-stop`, `quick-auth`, `quick-limit`, `quick-readonly`, `quick-oauth`.
 */
export const CloudflareQuick = ({ theme, running, address = "soft-lake-demo.trycloudflare.com", oauthAddress, copied }: { theme: ThemeName; running: boolean; address?: string; oauthAddress?: string; copied?: boolean }) => {
  const c = themes[theme];
  return (
    <>
      <ConnHead theme={theme} current="Cloudflare Quick" />
      <StateCard theme={theme} tone={running ? "ok" : "neutral"} icon={running ? "pass" : "circle-large-outline"} title="Cloudflare Quick" {...(running ? { detail: `https://${address}/mcp`, detailAnchor: "quick-url" } : {})}>
        <Status a="quick-state" theme={theme} tone={running ? "ok" : "neutral"} icon={running ? "pass" : "circle-large-outline"} label={running ? "Running (public URL)" : "Off"} />
        {running ? <Button a="quick-copy" theme={theme} icon={copied ? "check" : "copy"} label="Copy URL" /> : <Button a="quick-start" theme={theme} look="primary" icon="play" label="Start" />}
      </StateCard>
      <div data-a="quick-warning" style={{ marginTop: 14, padding: "12px 16px", borderRadius: 9, boxShadow: `inset 0 0 0 1px ${c.warning}` }}>
        <div style={{ display: "flex", gap: 9, ...text.row, color: c.text }}><Icon name="warning" size={17} color={c.warning} />Anyone with the address can reach it</div>
        {["The address is public.", "Every request needs a Bearer token that is allowed on Quick with read permission.", "With one, a caller can read files of the active workspace.", "OAuth is not offered and there is no uptime guarantee."].map((l) => <div key={l} style={{ margin: "4px 0 0 26px", ...text.small, color: c.text2 }}>{l}</div>)}
      </div>
      <Heading theme={theme}>{running ? "Current session" : "Access"}</Heading>
      {running && <Row a="quick-address" theme={theme} first tight icon="globe" title="Temporary address" detail={`https://${address}/mcp`}><Button a="quick-stop" theme={theme} look="danger" icon="debug-stop" label="Stop tunnel" /></Row>}
      <Row a="quick-auth" theme={theme} first={!running} tight icon="shield" title="Authentication" detail="Only Bearer tokens allowed on Quick are accepted."><Button theme={theme} look="link" icon="arrow-right" label="Manage tokens" /></Row>
      <Row a="quick-limit" theme={theme} tight icon="lock" title="Access limit" detail="The Quick Bearer route is limited to read access."><span data-a="quick-readonly" style={{ font: `600 13px/19px ${font.ui}`, color: c.text }}>Read only</span></Row>
      {oauthAddress && (
        <>
          <Heading theme={theme}>OAuth Quick session</Heading>
          <Row a="quick-oauth" theme={theme} first tight icon="key" title="OAuth Quick session" detail={`https://${oauthAddress}/mcp`}><Status theme={theme} tone="ok" icon="pass" label="Ready" /></Row>
          <div style={{ padding: "2px 10px", ...text.small, color: c.text3 }}>This separate session publishes OAuth sign-in and has its own address. It is managed under Authentication.</div>
        </>
      )}
    </>
  );
};

/** The question after Start on Cloudflare Quick. */
export const StartQuickDialog = ({ theme, at, until }: { theme: ThemeName; at: number; until?: number }) => (
  <PageDialog theme={theme} at={at} {...(until === undefined ? {} : { until })} icon="warning" tone="warn" title="Start a public Quick Tunnel?" confirm="Start Quick Tunnel"
    lines={["A Quick Tunnel publishes CodeMCP on a temporary public trycloudflare.com URL.", "Anyone who has both the URL and the access token can read files of the active workspace."]} />
);

/** Access → Connections → Local MCP. Anchors: `local-state`, `local-switch`, `local-url`, `local-copy`. */
export const LocalMcp = ({ theme, on, copied }: { theme: ThemeName; on: boolean; copied?: boolean }) => (
  <>
    <ConnHead theme={theme} current="Local MCP" />
    <StateCard theme={theme} tone={on ? "ok" : "neutral"} icon={on ? "pass" : "circle-large-outline"} title="Local MCP" detail={on ? "http://127.0.0.1:52114/mcp" : "No listening socket and no token."} detailAnchor="local-url">
      <Status a="local-state" theme={theme} tone={on ? "ok" : "neutral"} icon={on ? "pass" : "circle-large-outline"} label={on ? "Ready" : "Off"} />
      {on ? <Button a="local-copy" theme={theme} icon={copied ? "check" : "copy"} label="Copy URL" /> : <Button a="local-turn-on" theme={theme} look="primary" icon="play" label="Turn on" />}
    </StateCard>
    <div style={{ marginTop: 14 }}><Row theme={theme} first title="Local MCP over HTTP" detail="For MCP clients on this computer. Every request needs a Bearer token."><Switch a="local-switch" theme={theme} on={on} /></Row></div>
  </>
);

