// The only operations the Control Center can ask for. A button in the page carries an action id (and at most one target id);
// the host maps the id to an extension command here. The page can never name a command, a gateway method or a path, and every
// command it reaches asks for the same confirmations as when started from the sidebar or the Command Palette.

export const ROUTES = ["overview", "operations", "permissions", "connections", "authentication", "subagent", "browser", "telegram", "diagnostics", "about", "settings", "runtimes", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory", "plans", "capabilities", "whatsNew", "tools.call"] as const;
export type Route = (typeof ROUTES)[number];
export const isRoute = (v: unknown): v is Route => typeof v === "string" && (ROUTES as readonly string[]).includes(v);
/** Pages that are the details of one item and open in their own tab, never in the Control Center. */
export const DETAIL_ROUTES = ["tools.call"] as const;
export type DetailRoute = (typeof DETAIL_ROUTES)[number];
export const isDetailRoute = (v: unknown): v is DetailRoute => typeof v === "string" && (DETAIL_ROUTES as readonly string[]).includes(v);

export type TargetKind = "operation" | "mode" | "grant" | "oauthClient" | "subagentRun" | "endpoint" | "endpointTemplate" | "endpointAccount" | "endpointModel" | "change" | "asset" | "kernel" | "log" | "tracePayload" | "tgRequest" | "tgAccount" | "tgAccountRole" | "tgAccountCap" | "tgFeature" | "tgLanguage" | "tgNotifyEvent" | "tgNotifyLevel" | "tgNotifyMode" | "browserProfile" | "browserGrant" | "browserSession" | "browserTab" | "plan" | "planDecision" | "planComment" | "planSession" | "releaseAction" | "mcpClient" | "capServer" | "capDefinition" | "capBundle" | "capCaller";
/** The permission presets the gateway knows (`policy.get` lists the same ids); a button may name only one of these. */
export const MODE_IDS = ["read_only", "ask", "auto_execute", "trusted_workspace", "full_control"] as const;
export type ModeId = (typeof MODE_IDS)[number];
export const isModeId = (v: unknown): v is ModeId => typeof v === "string" && (MODE_IDS as readonly string[]).includes(v);
export type ActionSpec =
  | { kind: "command"; command: string; target?: TargetKind }
  | { kind: "ui"; ui: "copy-mcp-url" | "filter-activity" | "select-trace" | "trace-tab" | "trace-status" | "trace-scope" | "trace-live" | "trace-more" | "select-operation" | "filter-operation-kind" | "filter-operation-state" | "filter-operation-caller" | "operation-tab" | "runtimes-tab" | "oauth-page" | "subagent-run" | "subagent-tab" | "subagent-filter" | "auth-tab" | "connections-tab" | "telegram-tab" | "browser-tab" | "telegram-activity-filter" | "telegram-activity-page" | "select-plan" | "plans-tab" | "permissions-preview" | "permissions-compare" | "tokens" | "endpoints-nav" | "capabilities-tab" | "capabilities-select" | "capabilities-definition" | "capabilities-filter" | "capabilities-page" | "editor" };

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
  "oauth.enable": cmd("codemcp.oauth.enable"),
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
  "subagent.cancel": cmd("codemcp.subagent.cancel", "subagentRun"),
  "subagent.enable": cmd("codemcp.subagent.enable"),
  "subagent.disable": cmd("codemcp.subagent.disable"),
  "subagent.setScopeCeiling": cmd("codemcp.subagent.setScopeCeiling"),
  "subagent.setBudget": cmd("codemcp.subagent.setBudget"),
  "subagent.setMaxRunning": cmd("codemcp.subagent.setMaxRunning"),
  "subagent.addPathDeny": cmd("codemcp.subagent.addPathDeny"),
  "subagent.removePathDeny": cmd("codemcp.subagent.removePathDeny"),
  "models.endpoint.add": cmd("codemcp.models.endpoint.add"),
  "models.endpoint.addFrom": cmd("codemcp.models.endpoint.addFrom", "endpointTemplate"),
  "models.endpoint.headers": cmd("codemcp.models.endpoint.headers", "endpoint"),
  "models.account.setLimit": cmd("codemcp.models.account.setLimit", "endpointAccount"),
  "models.template.add": cmd("codemcp.models.template.add"),
  "models.template.edit": cmd("codemcp.models.template.edit", "endpointTemplate"),
  "models.endpoint.edit": cmd("codemcp.models.endpoint.edit", "endpoint"),
  "models.endpoint.test": cmd("codemcp.models.endpoint.test", "endpoint"),
  "models.endpoint.discover": cmd("codemcp.models.endpoint.discover", "endpoint"),
  "models.endpoint.addModel": cmd("codemcp.models.endpoint.addModel", "endpoint"),
  "models.model.edit": cmd("codemcp.models.model.edit", "endpointModel"),
  "models.model.remove": cmd("codemcp.models.model.remove", "endpointModel"),
  "models.endpoint.addAccount": cmd("codemcp.models.endpoint.addAccount", "endpoint"),
  "models.endpoint.remove": cmd("codemcp.models.endpoint.remove", "endpoint"),
  "models.account.setKey": cmd("codemcp.models.account.setKey", "endpointAccount"),
  "models.account.removeKey": cmd("codemcp.models.account.removeKey", "endpointAccount"),
  "models.account.remove": cmd("codemcp.models.account.remove", "endpointAccount"),
  "models.routing.setEffort": cmd("codemcp.models.routing.setEffort"),
  "models.template.remove": cmd("codemcp.models.template.remove", "endpointTemplate"),
  "models.cleanup.retry": cmd("codemcp.models.cleanup.retry"),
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
  "capabilities.server.add": cmd("codemcp.capabilities.addServer"),
  "capabilities.server.import": cmd("codemcp.capabilities.importServers"),
  "capabilities.server.edit": cmd("codemcp.capabilities.editServer", "capServer"),
  "capabilities.server.override": cmd("codemcp.capabilities.overrideServer", "capServer"),
  "capabilities.server.enable": cmd("codemcp.capabilities.enableServer", "capServer"),
  "capabilities.server.disable": cmd("codemcp.capabilities.disableServer", "capServer"),
  "capabilities.server.remove": cmd("codemcp.capabilities.removeServer", "capServer"),
  "capabilities.server.openSource": cmd("codemcp.capabilities.openSource", "capServer"),
  "capabilities.server.trust": cmd("codemcp.capabilities.trustServer", "capServer"),
  "capabilities.server.revoke": cmd("codemcp.capabilities.revokeServer", "capServer"),
  "capabilities.server.connect": cmd("codemcp.capabilities.connectServer", "capServer"),
  "capabilities.server.disconnect": cmd("codemcp.capabilities.disconnectServer", "capServer"),
  "capabilities.server.refresh": cmd("codemcp.capabilities.refreshServer", "capServer"),
  "capabilities.server.setCredential": cmd("codemcp.capabilities.setCredential", "capServer"),
  "capabilities.server.clearCredential": cmd("codemcp.capabilities.clearCredential", "capServer"),
  "capabilities.server.authorize": cmd("codemcp.capabilities.authorize", "capServer"),
  "capabilities.server.signOut": cmd("codemcp.capabilities.signOut", "capServer"),
  "capabilities.definition.trust": cmd("codemcp.capabilities.trustDefinition", "capDefinition"),
  "capabilities.definition.revoke": cmd("codemcp.capabilities.revokeDefinition", "capDefinition"),
  "capabilities.definition.open": cmd("codemcp.capabilities.openDefinition", "capDefinition"),
  "capabilities.profile.forCaller": cmd("codemcp.capabilities.selectProfile", "capCaller"),
  "capabilities.catalog.search": cmd("codemcp.capabilities.searchCatalog"),
  "capabilities.bundle.apply": cmd("codemcp.capabilities.applyBundle", "capDefinition"),
  "capabilities.bundle.applyFile": cmd("codemcp.capabilities.applyBundleFile"),
  "capabilities.excludeLocal": cmd("codemcp.capabilities.excludeLocalConfig"),
  "capabilities.openSetting": cmd("codemcp.capabilities.openSetting"),
  "capabilities.server.lock": cmd("codemcp.capabilities.lockServer", "capServer"),
  "capabilities.server.sessionDisable": cmd("codemcp.capabilities.disableForSession", "capServer"),
  "capabilities.server.sessionEnable": cmd("codemcp.capabilities.enableForSession", "capServer"),
  "capabilities.bundle.remove": cmd("codemcp.capabilities.removeBundle", "capBundle"),
  "ui.capabilities.tab": { kind: "ui", ui: "capabilities-tab" },
  "ui.capabilities.select": { kind: "ui", ui: "capabilities-select" },
  "ui.capabilities.definition": { kind: "ui", ui: "capabilities-definition" },
  "ui.capabilities.filter": { kind: "ui", ui: "capabilities-filter" },
  "ui.capabilities.page": { kind: "ui", ui: "capabilities-page" },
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
  "ui.auth.tab": { kind: "ui", ui: "auth-tab" },
  "ui.tokens.new": { kind: "ui", ui: "tokens" },
  "ui.tokens.edit": { kind: "ui", ui: "tokens" },
  "ui.tokens.filter": { kind: "ui", ui: "tokens" },
  "ui.tokens.showSaved": { kind: "ui", ui: "tokens" },
  "ui.tokens.revoke": { kind: "ui", ui: "tokens" },
  "ui.tokens.delete": { kind: "ui", ui: "tokens" },
  "ui.tokens.legacy": { kind: "ui", ui: "tokens" },
  "ui.tokens.reset": { kind: "ui", ui: "tokens" },
  "ui.editor.resume": { kind: "ui", ui: "editor" },
  "ui.editor.discard": { kind: "ui", ui: "editor" },
  "ui.editor.drafts": { kind: "ui", ui: "editor" },
  "ui.named.edit": { kind: "ui", ui: "editor" },
  "ui.editor.routing": { kind: "ui", ui: "editor" },
  "ui.permissions.preview": { kind: "ui", ui: "permissions-preview" },
  "ui.connections.tab": { kind: "ui", ui: "connections-tab" },
  "connections.copyUrl": { kind: "ui", ui: "copy-mcp-url" },
  "ui.subagent.tab": { kind: "ui", ui: "subagent-tab" },
  "ui.subagent.filter": { kind: "ui", ui: "subagent-filter" },
  "ui.subagent.run": { kind: "ui", ui: "subagent-run" },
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
  /** The id of the thing the action is about, for actions that need one; checked against live state before anything runs. */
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
  /** Heading of the folded menu part this item belongs to; neighbours with the same one are drawn together. */
  section?: string;
  /** The choice in force: announced as pressed and drawn selected, not faded. */
  pressed?: boolean;
}
