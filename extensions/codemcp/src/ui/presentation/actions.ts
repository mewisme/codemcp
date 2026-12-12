// The only operations the Control Center can ask for. A button in the page carries an action id (and at most one target id);
// the host maps the id to an extension command here. The page can never name a command, a gateway method or a path, and every
// command it reaches asks for the same confirmations as when started from the sidebar or the Command Palette.

export const ROUTES = ["overview", "operations", "permissions", "connections", "authentication", "agents", "managed", "providers", "browser", "diagnostics", "about", "settings", "runtimes", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory"] as const;
export type Route = (typeof ROUTES)[number];
export const isRoute = (v: unknown): v is Route => typeof v === "string" && (ROUTES as readonly string[]).includes(v);

export type TargetKind = "agent" | "provider" | "operation" | "mode" | "authMode" | "grant" | "managedAgent" | "change" | "asset" | "kernel" | "log" | "tracePayload";
/** The permission presets the gateway knows (`policy.get` lists the same ids); a button may name only one of these. */
export const MODE_IDS = ["read_only", "ask", "auto_execute", "trusted_workspace", "full_control"] as const;
export type ModeId = (typeof MODE_IDS)[number];
export const isModeId = (v: unknown): v is ModeId => typeof v === "string" && (MODE_IDS as readonly string[]).includes(v);
export type ActionSpec =
  | { kind: "command"; command: string; target?: TargetKind }
  | { kind: "ui"; ui: "select-agent" | "filter-agents" | "filter-activity" | "select-trace" | "trace-tab" | "trace-status" | "trace-scope" | "trace-live" | "trace-more" | "select-operation" | "filter-operation-kind" | "filter-operation-state" | "oauth-page" | "select-managed" | "auth-tab" | "connections-tab" };

const cmd = (command: string, target?: TargetKind): ActionSpec => (target ? { kind: "command", command, target } : { kind: "command", command });

export const ACTIONS = {
  "workspace.activate": cmd("codemcp.activateHere"),
  "workspace.deactivate": cmd("codemcp.deactivate"),
  "workspace.pick": cmd("codemcp.pickWorkspace"),
  "workspace.reconcile": cmd("codemcp.reconcile"),
  "operation.stop": cmd("codemcp.operations.stop", "operation"),
  "operations.stopEligibleAndDeactivate": cmd("codemcp.operations.stopEligibleAndDeactivate"),
  "terminal.open": cmd("codemcp.terminals.open", "operation"),
  "terminals.cleanup": cmd("codemcp.terminals.cleanup"),
  "log.open": cmd("codemcp.logs.open", "log"),
  "logs.clearWorkspace": cmd("codemcp.logs.clearWorkspace"),
  "logs.clearAll": cmd("codemcp.logs.clearAll"),
  "change.diff": cmd("codemcp.changes.openDiff", "change"),
  "permissions.setMode": cmd("codemcp.permissions.setMode", "mode"),
  "permissions.reset": cmd("codemcp.permissions.reset"),
  "gateway.restart": cmd("codemcp.restartGateway"),
  "gateway.copyConnection": cmd("codemcp.mcp.copyConnection"),
  "localHttp.enable": cmd("codemcp.localHttp.enable"),
  "localHttp.disable": cmd("codemcp.localHttp.disable"),
  "diagnostics.copy": cmd("codemcp.diagnostics.copy"),
  "about.copy": cmd("codemcp.about.copy"),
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
  "oauth.setMode": cmd("codemcp.oauth.setMode", "authMode"),
  "oauth.enable": cmd("codemcp.oauth.enable"),
  "oauth.disable": cmd("codemcp.oauth.disable"),
  "oauth.setPublicUrl": cmd("codemcp.oauth.setPublicUrl"),
  "oauth.switchIngress": cmd("codemcp.oauth.switchIngress"),
  "oauth.copyUrl": cmd("codemcp.oauth.copyUrl"),
  "oauth.test": cmd("codemcp.oauth.test"),
  "oauth.reviewPending": cmd("codemcp.oauth.reviewPending"),
  "oauth.revoke": cmd("codemcp.oauth.revoke", "grant"),
  "oauth.revokeAll": cmd("codemcp.oauth.revokeAll"),
  "managed.enable": cmd("codemcp.managed.enable"),
  "managed.disable": cmd("codemcp.managed.disable"),
  "managed.check": cmd("codemcp.managed.check"),
  "managed.configureConnector": cmd("codemcp.managed.configureConnector"),
  "managed.chooseBrowser": cmd("codemcp.managed.chooseBrowser"),
  "managed.setProfile": cmd("codemcp.managed.setProfile"),
  "managed.setMaxAgents": cmd("codemcp.managed.setMaxAgents"),
  "managed.cancel": cmd("codemcp.managed.cancel", "managedAgent"),
  "managed.copyResult": cmd("codemcp.managed.copyResult", "managedAgent"),
  "runtimes.retry": cmd("codemcp.runtimes.retry", "asset"),
  "runtimes.reinstall": cmd("codemcp.runtimes.reinstall", "asset"),
  "runtimes.rollback": cmd("codemcp.runtimes.rollback", "asset"),
  "runtimes.cleanup": cmd("codemcp.runtimes.cleanup", "asset"),
  "runtimes.cancelInstall": cmd("codemcp.runtimes.cancelInstall", "asset"),
  "runtimes.stopKernel": cmd("codemcp.runtimes.stopKernel", "kernel"),
  "runtimes.resetKernel": cmd("codemcp.runtimes.resetKernel", "kernel"),
  "memory.manage": cmd("codemcp.memory.manage"),
  "context.debug": cmd("codemcp.context.debug"),
  "audit.open": cmd("codemcp.showAuditLog"),
  "trace.openPayload": cmd("codemcp.trace.openPayload", "tracePayload"),
  "trace.export": cmd("codemcp.trace.export"),
  "trace.clear": cmd("codemcp.trace.clear"),
  "trace.configure": cmd("codemcp.trace.configure"),
  "help.openGuide": cmd("codemcp.help.openGuide"),
  "agents.list": cmd("codemcp.agents.monitor"),
  "ui.agent.select": { kind: "ui", ui: "select-agent" },
  "ui.agent.filter": { kind: "ui", ui: "filter-agents" },
  "ui.activity.filter": { kind: "ui", ui: "filter-activity" },
  "ui.trace.select": { kind: "ui", ui: "select-trace" },
  "ui.trace.tab": { kind: "ui", ui: "trace-tab" },
  "ui.trace.status": { kind: "ui", ui: "trace-status" },
  "ui.trace.scope": { kind: "ui", ui: "trace-scope" },
  "ui.trace.live": { kind: "ui", ui: "trace-live" },
  "ui.trace.more": { kind: "ui", ui: "trace-more" },
  "ui.operation.select": { kind: "ui", ui: "select-operation" },
  "ui.operation.filterKind": { kind: "ui", ui: "filter-operation-kind" },
  "ui.operation.filterState": { kind: "ui", ui: "filter-operation-state" },
  "ui.oauth.page": { kind: "ui", ui: "oauth-page" },
  "ui.managed.select": { kind: "ui", ui: "select-managed" },
  "ui.auth.tab": { kind: "ui", ui: "auth-tab" },
  "ui.connections.tab": { kind: "ui", ui: "connections-tab" },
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
  /** Why the button cannot be used right now. The button stays visible, does nothing, and the reason is shown as text next to it. */
  disabledReason?: string;
}
