// The only operations the Control Center can ask for. A button in the page carries an action id (and at most one target id);
// the host maps the id to an extension command here. The page can never name a command, a gateway method or a path, and every
// command it reaches asks for the same confirmations as when started from the sidebar or the Command Palette.

export const ROUTES = ["overview", "agents", "providers", "browser", "connections", "diagnostics", "tools.activity", "tools.reviews", "tools.skills", "tools.memory"] as const;
export type Route = (typeof ROUTES)[number];
export const isRoute = (v: unknown): v is Route => typeof v === "string" && (ROUTES as readonly string[]).includes(v);

export type TargetKind = "agent" | "provider";
export type ActionSpec =
  | { kind: "command"; command: string; target?: TargetKind }
  | { kind: "ui"; ui: "select-agent" | "filter-agents" | "filter-activity" };

const cmd = (command: string, target?: TargetKind): ActionSpec => (target ? { kind: "command", command, target } : { kind: "command", command });

export const ACTIONS = {
  "workspace.activate": cmd("codemcp.activateHere"),
  "workspace.deactivate": cmd("codemcp.deactivate"),
  "workspace.pick": cmd("codemcp.pickWorkspace"),
  "workspace.reconcile": cmd("codemcp.reconcile"),
  "gateway.restart": cmd("codemcp.restartGateway"),
  "gateway.copyConnection": cmd("codemcp.mcp.copyConnection"),
  "diagnostics.copy": cmd("codemcp.diagnostics.copy"),
  "settings.open": cmd("codemcp.settings.open"),
  "data.refresh": cmd("codemcp.views.refresh"),
  "provider.login": cmd("codemcp.provider.login", "provider"),
  "provider.done": cmd("codemcp.provider.done", "provider"),
  "provider.verify": cmd("codemcp.provider.verify", "provider"),
  "provider.disconnect": cmd("codemcp.provider.disconnect", "provider"),
  "provider.forget": cmd("codemcp.provider.forget", "provider"),
  "agent.openChat": cmd("codemcp.agent.openChat", "agent"),
  "agent.copyPrompt": cmd("codemcp.agent.copyPrompt", "agent"),
  "agent.pasteReply": cmd("codemcp.agent.pasteReply", "agent"),
  "agent.cancel": cmd("codemcp.agent.cancel", "agent"),
  "agent.revive": cmd("codemcp.agent.revive", "agent"),
  "agent.viewResult": cmd("codemcp.agent.viewResult", "agent"),
  "browser.chooseBackend": cmd("codemcp.browser.chooseBackend"),
  "browser.chooseInstalled": cmd("codemcp.browser.chooseInstalled"),
  "browser.rescan": cmd("codemcp.browser.rescan"),
  "browser.test": cmd("codemcp.browser.test"),
  "browser.disableInstalled": cmd("codemcp.browser.disableInstalled"),
  "browser.closeAll": cmd("codemcp.browser.closeAll"),
  "openai.setCredential": cmd("codemcp.openai.setCredential"),
  "openai.removeCredential": cmd("codemcp.openai.removeCredential"),
  "openai.enable": cmd("codemcp.openai.enable"),
  "openai.disable": cmd("codemcp.openai.disable"),
  "openai.test": cmd("codemcp.openai.test"),
  "openai.reconnect": cmd("codemcp.openai.reconnect"),
  "cloudflare.setNamedToken": cmd("codemcp.cloudflare.setNamedToken"),
  "cloudflare.removeNamedToken": cmd("codemcp.cloudflare.removeNamedToken"),
  "cloudflare.named.enable": cmd("codemcp.cloudflare.named.enable"),
  "cloudflare.named.disable": cmd("codemcp.cloudflare.named.disable"),
  "cloudflare.named.reconnect": cmd("codemcp.cloudflare.named.reconnect"),
  "cloudflare.startQuick": cmd("codemcp.cloudflare.startQuick"),
  "cloudflare.stopQuick": cmd("codemcp.cloudflare.stopQuick"),
  "memory.manage": cmd("codemcp.memory.manage"),
  "context.debug": cmd("codemcp.context.debug"),
  "audit.open": cmd("codemcp.showAuditLog"),
  "agents.list": cmd("codemcp.agents.monitor"),
  "ui.agent.select": { kind: "ui", ui: "select-agent" },
  "ui.agent.filter": { kind: "ui", ui: "filter-agents" },
  "ui.activity.filter": { kind: "ui", ui: "filter-activity" },
} as const satisfies Record<string, ActionSpec>;

export type ActionId = keyof typeof ACTIONS;
export const ACTION_IDS = Object.keys(ACTIONS) as ActionId[];
export const isActionId = (v: unknown): v is ActionId => typeof v === "string" && Object.prototype.hasOwnProperty.call(ACTIONS, v);

/** A control the page may show: a link to another page, or an allowlisted action. */
export interface Button {
  label: string;
  /** Codicon id (no `$(…)` wrapper). */
  icon?: string;
  route?: Route;
  action?: ActionId;
  /** Agent or provider id for actions that need one; checked against live state before anything runs. */
  target?: string;
  primary?: boolean;
  /** An effect that is hard to undo; styled apart and always behind the command's own confirmation. */
  danger?: boolean;
}
