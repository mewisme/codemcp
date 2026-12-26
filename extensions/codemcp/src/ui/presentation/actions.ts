// The only operations the Control Center can ask for. A button in the page carries an action id (and at most one target id);
// the host maps the id to an extension command here. The page can never name a command, a gateway method or a path, and every
// command it reaches asks for the same confirmations as when started from the sidebar or the Command Palette.

export const ROUTES = ["overview", "operations", "permissions", "connections", "authentication", "agents", "managed", "backends", "browser", "telegram", "diagnostics", "about", "settings", "runtimes", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory", "plans", "whatsNew", "managed.detail", "tools.call"] as const;
export type Route = (typeof ROUTES)[number];
export const isRoute = (v: unknown): v is Route => typeof v === "string" && (ROUTES as readonly string[]).includes(v);
/** Pages that are the details of one item and open in their own tab, never in the Control Center. */
export const DETAIL_ROUTES = ["managed.detail", "tools.call"] as const;
export type DetailRoute = (typeof DETAIL_ROUTES)[number];
export const isDetailRoute = (v: unknown): v is DetailRoute => typeof v === "string" && (DETAIL_ROUTES as readonly string[]).includes(v);

export type TargetKind = "agent" | "account" | "operation" | "mode" | "grant" | "oauthClient" | "managedAgent" | "backend" | "endpoint" | "endpointTemplate" | "endpointAccount" | "change" | "asset" | "kernel" | "log" | "tracePayload" | "tgRequest" | "tgAccount" | "tgAccountRole" | "tgAccountCap" | "tgFeature" | "tgLanguage" | "tgNotifyEvent" | "tgNotifyLevel" | "tgNotifyMode" | "browserProfile" | "browserGrant" | "browserSession" | "browserTab" | "plan" | "planDecision" | "planComment" | "planSession" | "releaseAction" | "mcpClient";
/** The permission presets the gateway knows (`policy.get` lists the same ids); a button may name only one of these. */
export const MODE_IDS = ["read_only", "ask", "auto_execute", "trusted_workspace", "full_control"] as const;
export type ModeId = (typeof MODE_IDS)[number];
export const isModeId = (v: unknown): v is ModeId => typeof v === "string" && (MODE_IDS as readonly string[]).includes(v);
export type ActionSpec =
  | { kind: "command"; command: string; target?: TargetKind }
  | { kind: "ui"; ui: "copy-mcp-url" | "select-agent" | "filter-agents" | "filter-activity" | "select-trace" | "trace-tab" | "trace-status" | "trace-scope" | "trace-live" | "trace-more" | "select-operation" | "filter-operation-kind" | "filter-operation-state" | "filter-operation-caller" | "operation-tab" | "runtimes-tab" | "oauth-page" | "select-managed" | "auth-tab" | "backends-tab" | "connections-tab" | "telegram-tab" | "browser-tab" | "telegram-activity-filter" | "telegram-activity-page" | "select-plan" | "plans-tab" | "permissions-preview" | "permissions-compare" | "tokens" | "endpoints-nav" };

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
  "account.login": cmd("codemcp.account.login", "account"),
  "account.done": cmd("codemcp.account.done", "account"),
  "account.verify": cmd("codemcp.account.verify", "account"),
  "account.disconnect": cmd("codemcp.account.disconnect", "account"),
  "account.forget": cmd("codemcp.account.forget", "account"),
  "agent.openChat": cmd("codemcp.agent.openChat", "agent"),
  "agent.copyPrompt": cmd("codemcp.agent.copyPrompt", "agent"),
  "agent.pasteReply": cmd("codemcp.agent.pasteReply", "agent"),
  "agent.cancel": cmd("codemcp.agent.cancel", "agent"),
  "agent.revive": cmd("codemcp.agent.revive", "agent"),
  "agent.viewResult": cmd("codemcp.agent.viewResult", "agent"),
  "browser.test": cmd("codemcp.browser.test"),
  "browser.closeAll": cmd("codemcp.browser.closeAll"),
  "browser.profile.create": cmd("codemcp.browser.profile.create"),
  "browser.profile.delete": cmd("codemcp.browser.profile.delete", "browserProfile"),
  "browser.profile.setMode": cmd("codemcp.browser.profile.setMode", "browserProfile"),
  "browser.profile.grant": cmd("codemcp.browser.profile.grant", "browserProfile"),
  "browser.profile.revoke": cmd("codemcp.browser.profile.revoke", "browserGrant"),
  "browser.session.close": cmd("codemcp.browser.session.close", "browserSession"),
  "browser.session.closeTab": cmd("codemcp.browser.session.closeTab", "browserTab"),
  "browser.session.restart": cmd("codemcp.browser.session.restart", "browserSession"),
  "browser.viewer.open": cmd("codemcp.browser.viewer.open", "browserSession"),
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
  "oauth.setPublicUrl": cmd("codemcp.oauth.setPublicUrl"),
  "oauth.switchIngress": cmd("codemcp.oauth.switchIngress"),
  "oauth.copyUrl": cmd("codemcp.oauth.copyUrl"),
  "oauth.test": cmd("codemcp.oauth.test"),
  "oauth.reviewPending": cmd("codemcp.oauth.reviewPending"),
  "oauth.revoke": cmd("codemcp.oauth.revoke", "grant"),
  "oauth.revokeAll": cmd("codemcp.oauth.revokeAll"),
  "oauth.deleteRevoked": cmd("codemcp.oauth.deleteRevoked", "grant"),
  "oauth.client.create": cmd("codemcp.oauth.client.create"),
  "oauth.client.delete": cmd("codemcp.oauth.client.delete", "oauthClient"),
  "telegram.configureToken": cmd("codemcp.telegram.configureToken"),
  "telegram.removeToken": cmd("codemcp.telegram.removeToken"),
  "telegram.test": cmd("codemcp.telegram.test"),
  "telegram.enable": cmd("codemcp.telegram.enable"),
  "telegram.disable": cmd("codemcp.telegram.disable"),
  "telegram.reconnect": cmd("codemcp.telegram.reconnect"),
  "telegram.removeWebhook": cmd("codemcp.telegram.removeWebhook"),
  "telegram.openBotFather": cmd("codemcp.telegram.openBotFather"),
  "telegram.pairing.generate": cmd("codemcp.telegram.pairing.generate"),
  "telegram.pairing.regenerate": cmd("codemcp.telegram.pairing.regenerate"),
  "telegram.pairing.cancel": cmd("codemcp.telegram.pairing.cancel"),
  "telegram.pairing.openTelegram": cmd("codemcp.telegram.pairing.openTelegram"),
  "telegram.language.set": cmd("codemcp.telegram.language.set", "tgLanguage"),
  "telegram.pairing.allow": cmd("codemcp.telegram.pairing.allow"),
  "telegram.pairing.disallow": cmd("codemcp.telegram.pairing.disallow"),
  "telegram.review": cmd("codemcp.telegram.review", "tgRequest"),
  "telegram.account.setRole": cmd("codemcp.telegram.account.setRole", "tgAccountRole"),
  "telegram.account.toggleEnabled": cmd("codemcp.telegram.account.toggleEnabled", "tgAccount"),
  "telegram.account.revoke": cmd("codemcp.telegram.account.revoke", "tgAccount"),
  "telegram.account.toggleCapability": cmd("codemcp.telegram.account.toggleCapability", "tgAccountCap"),
  "telegram.feature.toggle": cmd("codemcp.telegram.feature.toggle", "tgFeature"),
  "telegram.notify.toggleGlobal": cmd("codemcp.telegram.notify.toggleGlobal"),
  "telegram.notify.toggleEvent": cmd("codemcp.telegram.notify.toggleEvent", "tgNotifyEvent"),
  "telegram.notify.setLevel": cmd("codemcp.telegram.notify.setLevel", "tgNotifyLevel"),
  "telegram.notify.setMode": cmd("codemcp.telegram.notify.setMode", "tgNotifyMode"),
  "telegram.notify.quietHours": cmd("codemcp.telegram.notify.quietHours", "tgAccount"),
  "managed.cancel": cmd("codemcp.managed.cancel", "managedAgent"),
  "managed.copyResult": cmd("codemcp.managed.copyResult", "managedAgent"),
  "managed.delete": cmd("codemcp.managed.delete", "managedAgent"),
  "backends.enable": cmd("codemcp.backends.enable", "backend"),
  "backends.disable": cmd("codemcp.backends.disable", "backend"),
  "backends.check": cmd("codemcp.backends.check", "backend"),
  "backends.moveUp": cmd("codemcp.backends.moveUp", "backend"),
  "backends.moveDown": cmd("codemcp.backends.moveDown", "backend"),
  "backends.setScopeCeiling": cmd("codemcp.backends.setScopeCeiling", "backend"),
  "backends.setBudget": cmd("codemcp.backends.setBudget", "backend"),
  "backends.setConnector": cmd("codemcp.backends.setConnector", "backend"),
  "backends.setConcurrency": cmd("codemcp.backends.setConcurrency", "backend"),
  "backends.setModelCeiling": cmd("codemcp.backends.setModelCeiling", "backend"),
  "backends.setEffortCeiling": cmd("codemcp.backends.setEffortCeiling", "backend"),
  "backends.setMaxAgents": cmd("codemcp.backends.setMaxAgents"),
  "backends.setFanout": cmd("codemcp.backends.setFanout"),
  "backends.toggleSpillover": cmd("codemcp.backends.toggleSpillover"),
  "backends.toggleClaimGuard": cmd("codemcp.backends.toggleClaimGuard"),
  "backends.addPathDeny": cmd("codemcp.backends.addPathDeny"),
  "backends.removePathDeny": cmd("codemcp.backends.removePathDeny"),
  "backends.endpoint.add": cmd("codemcp.backends.endpoint.add"),
  "backends.endpoint.edit": cmd("codemcp.backends.endpoint.edit", "endpoint"),
  "backends.endpoint.test": cmd("codemcp.backends.endpoint.test", "endpoint"),
  "backends.endpoint.discover": cmd("codemcp.backends.endpoint.discover", "endpoint"),
  "backends.endpoint.addModel": cmd("codemcp.backends.endpoint.addModel", "endpoint"),
  "backends.endpoint.addAccount": cmd("codemcp.backends.endpoint.addAccount", "endpoint"),
  "backends.endpoint.remove": cmd("codemcp.backends.endpoint.remove", "endpoint"),
  "backends.account.setKey": cmd("codemcp.backends.account.setKey", "endpointAccount"),
  "backends.account.removeKey": cmd("codemcp.backends.account.removeKey", "endpointAccount"),
  "backends.account.remove": cmd("codemcp.backends.account.remove", "endpointAccount"),
  "backends.routing.setEffort": cmd("codemcp.backends.routing.setEffort"),
  "backends.template.remove": cmd("codemcp.backends.template.remove", "endpointTemplate"),
  "backends.cleanup.retry": cmd("codemcp.backends.cleanup.retry"),
  "runtimes.retry": cmd("codemcp.runtimes.retry", "asset"),
  "runtimes.reinstall": cmd("codemcp.runtimes.reinstall", "asset"),
  "runtimes.cleanup": cmd("codemcp.runtimes.cleanup", "asset"),
  "runtimes.cancelInstall": cmd("codemcp.runtimes.cancelInstall", "asset"),
  "runtimes.stopKernel": cmd("codemcp.runtimes.stopKernel", "kernel"),
  "runtimes.resetKernel": cmd("codemcp.runtimes.resetKernel", "kernel"),
  "memory.manage": cmd("codemcp.memory.manage"),
  "release.run": cmd("codemcp.release.run", "releaseAction"),
  "release.done": cmd("codemcp.release.done", "releaseAction"),
  "release.undo": cmd("codemcp.release.undo", "releaseAction"),
  "mcp.clientDismiss": cmd("codemcp.mcp.dismissClient", "mcpClient"),
  "context.debug": cmd("codemcp.context.debug"),
  "audit.open": cmd("codemcp.showAuditLog"),
  "trace.openPayload": cmd("codemcp.trace.openPayload", "tracePayload"),
  "trace.copyPayload": cmd("codemcp.trace.copyPayload", "tracePayload"),
  "trace.export": cmd("codemcp.trace.export"),
  "trace.clear": cmd("codemcp.trace.clear"),
  "trace.configure": cmd("codemcp.trace.configure"),
  "help.openGuide": cmd("codemcp.help.openGuide"),
  "agents.list": cmd("codemcp.agents.monitor"),
  "plans.review": cmd("codemcp.plans.review", "plan"),
  "plans.edit": cmd("codemcp.plans.edit", "plan"),
  "plans.lockDecision": cmd("codemcp.plans.lockDecision", "planDecision"),
  "plans.comment": cmd("codemcp.plans.comment", "plan"),
  "plans.resolveComment": cmd("codemcp.plans.resolveComment", "planComment"),
  "plans.reject": cmd("codemcp.plans.reject", "plan"),
  "plans.archive": cmd("codemcp.plans.archive", "plan"),
  "plans.restore": cmd("codemcp.plans.restore", "plan"),
  "plans.delete": cmd("codemcp.plans.delete", "plan"),
  "plans.copyImplementPrompt": cmd("codemcp.plans.copyImplementPrompt", "plan"),
  "plans.session.end": cmd("codemcp.plans.session.end", "planSession"),
  "plans.session.enroll": cmd("codemcp.plans.session.enroll", "planSession"),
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
  "ui.operation.filterCaller": { kind: "ui", ui: "filter-operation-caller" },
  "ui.operation.tab": { kind: "ui", ui: "operation-tab" },
  "ui.runtimes.tab": { kind: "ui", ui: "runtimes-tab" },
  "ui.oauth.page": { kind: "ui", ui: "oauth-page" },
  "ui.managed.select": { kind: "ui", ui: "select-managed" },
  "ui.auth.tab": { kind: "ui", ui: "auth-tab" },
  "ui.tokens.new": { kind: "ui", ui: "tokens" },
  "ui.tokens.edit": { kind: "ui", ui: "tokens" },
  "ui.tokens.close": { kind: "ui", ui: "tokens" },
  "ui.tokens.filter": { kind: "ui", ui: "tokens" },
  "ui.tokens.revoke": { kind: "ui", ui: "tokens" },
  "ui.tokens.delete": { kind: "ui", ui: "tokens" },
  "ui.tokens.legacy": { kind: "ui", ui: "tokens" },
  "ui.tokens.reset": { kind: "ui", ui: "tokens" },
  "ui.permissions.preview": { kind: "ui", ui: "permissions-preview" },
  "ui.connections.tab": { kind: "ui", ui: "connections-tab" },
  "connections.copyUrl": { kind: "ui", ui: "copy-mcp-url" },
  "ui.backends.tab": { kind: "ui", ui: "backends-tab" },
  "ui.endpoints.nav": { kind: "ui", ui: "endpoints-nav" },
  "ui.telegram.tab": { kind: "ui", ui: "telegram-tab" },
  "ui.browser.tab": { kind: "ui", ui: "browser-tab" },
  "ui.telegram.activityFilter": { kind: "ui", ui: "telegram-activity-filter" },
  "ui.telegram.activityPage": { kind: "ui", ui: "telegram-activity-page" },
  "ui.plans.select": { kind: "ui", ui: "select-plan" },
  "ui.plans.tab": { kind: "ui", ui: "plans-tab" },
} as const satisfies Record<string, ActionSpec>;

export type ActionId = keyof typeof ACTIONS;
export const ACTION_IDS = Object.keys(ACTIONS) as ActionId[];
export const isActionId = (v: unknown): v is ActionId => typeof v === "string" && Object.prototype.hasOwnProperty.call(ACTIONS, v);

/** A control the page may show: a link to another page, or an allowlisted action. */
export interface Button {
  label: string;
  /** Icon name (no `$(…)` wrapper). */
  icon?: string;
  /** Drawn as the icon alone (the label stays as its title and accessible name). Needs an `icon`. */
  iconOnly?: boolean;
  route?: Route;
  action?: ActionId;
  /** Agent or provider id for actions that need one; checked against live state before anything runs. */
  target?: string;
  primary?: boolean;
  /** An effect that is hard to undo; styled apart and always behind the command's own confirmation. */
  danger?: boolean;
  /** Drawn as a text link with an arrow (a secondary way somewhere, not a step to take). */
  link?: boolean;
  /** Why the button cannot be used right now. The button stays visible, does nothing, and the reason is shown as text next to it. */
  disabledReason?: string;
  /** Parts of one split button name the same group and are drawn joined; buttons without one always stand apart. */
  group?: string;
  /** The choice in force: announced as pressed and drawn selected, not faded. */
  pressed?: boolean;
}
