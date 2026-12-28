// The authentication policy in words, shared by the Authentication page and the confirmation that applies a change.
import { t } from "../../i18n.js";
import type { AuthBlockerKey, AuthMethod, AuthRoute, AuthRouteId, AuthWarning } from "../auth-policy.js";

export const methodName = (m: AuthMethod): string => (m === "oauth" ? t("presentation.auth.oauth") : t("presentation.auth.bearer_token"));

export const methodsText = (methods: readonly AuthMethod[]): string => (methods.length > 0 ? methods.map(methodName).join(" + ") : t("common.none"));

export function routeName(id: AuthRouteId): string {
  switch (id) {
    case "local": return t("presentation.auth.local_mcp");
    case "named": return t("presentation.auth.cloudflare_named");
    case "quick": return t("presentation.auth.cloudflare_quick");
    case "oauth": return t("presentation.auth.oauth_address");
  }
}

export function issueText(issue: AuthRoute["issues"][number]): string {
  switch (issue.key) {
    case "method_disabled": return t("presentation.auth.method_is_turned_off", { method: issue.method === undefined ? "" : methodName(issue.method) });
    case "oauth_not_running": return t("presentation.auth.oauth_is_not_running");
    case "bearer_no_grant": return t("presentation.auth.no_token_has_this_connection");
    case "no_method": return t("presentation.auth.every_request_is_refused");
  }
}

export function blockerText(key: AuthBlockerKey): string {
  switch (key) {
    case "method_required": return t("presentation.auth.choose_at_least_one_method");
    case "openai_tunnel_configured": return t("presentation.auth.openai_tunnel_blocks_off");
    case "named_tunnel_configured": return t("presentation.auth.named_tunnel_blocks_off");
    case "quick_tunnel_configured": return t("presentation.auth.quick_tunnel_blocks_off");
    case "oauth_enabled": return t("presentation.auth.oauth_blocks_off");
  }
}

export function warningText(w: AuthWarning): string {
  switch (w.key) {
    case "starts_quick_tunnel": return t("presentation.auth.starts_quick_tunnel");
    case "route_loses_all_methods": return t("presentation.auth.route_loses_every_method", { route: w.route === undefined ? "" : routeName(w.route) });
    case "issuer_changes": return t("presentation.auth.clients_lose_the_oauth_address", { count: w.grants ?? 1 });
  }
}
