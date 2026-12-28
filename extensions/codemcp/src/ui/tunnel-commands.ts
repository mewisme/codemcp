import { t } from "../i18n.js";
import type { CloudflareTunnels } from "./cloudflare.js";
import type { OpenAiTunnel } from "./tunnel.js";

export interface TunnelCommandDeps {
  openai: OpenAiTunnel;
  cloudflare: CloudflareTunnels;
  /** Writes a `codemcp.` setting at the user level. */
  update(key: string, value: boolean): PromiseLike<void>;
  /** Runs an action and tells the owner when it failed. */
  run(what: string, fn: () => Promise<void>): Promise<void>;
}

/** The commands behind the Reconnect, Turn on and Turn off buttons of the tunnels. */
export function tunnelCommands(d: TunnelCommandDeps): Record<string, () => Promise<void>> {
  return {
    "codemcp.openai.reconnect": () => d.run(t("ui.activate.reconnect_the_openai_tunnel"), async () => { await d.openai.sync("force"); }),
    "codemcp.cloudflare.named.reconnect": () => d.run(t("ui.activate.reconnect_the_named_tunnel"), () => d.cloudflare.reconnect()),
    "codemcp.openai.enable": async () => { await d.update("openai.enabled", true); },
    // The setting may be off already while another editor keeps the tunnel on: then no change follows, and the button still turns it off.
    "codemcp.openai.disable": async () => { await d.update("openai.enabled", false); await d.openai.sync("stop"); },
    "codemcp.cloudflare.named.disable": async () => { await d.update("cloudflare.named.enabled", false); await d.cloudflare.sync("stop"); },
  };
}
