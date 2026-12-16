// The wording of what the gateway reports as a code. A readiness item, a storage condition or an OAuth check arrives as
// `{key, params, detail}`: `key` is a stable code (`web.signed_in_ok`), `params` its named string values, `detail` the English
// sentence the gateway also logs. The owner reads the localized sentence of the key; a key this build does not know (a newer
// gateway) shows `detail`. Every message key below is a literal so `scripts/check-l10n.mjs` can see it.
import { t } from "../i18n.js";
import { field } from "./wire.js";

/** A message the gateway sends as a code. */
export interface Coded {
  /** The code; empty when the gateway sent none. */
  key: string;
  /** The named values of the sentence. */
  params: Readonly<Record<string, string>>;
  /** The English sentence. */
  detail: string;
}

type Params = Readonly<Record<string, string>>;

/** Reads `key` and `params` of a wire object. Never throws: the code only chooses the wording, so a missing or malformed one (an
 * earlier gateway sends neither) means the English `detail` is shown. */
export function parseCode(x: object): Pick<Coded, "key" | "params"> {
  const key = field(x, "key");
  const raw = field(x, "params");
  const params: Record<string, string> = {};
  if (typeof raw === "object" && raw !== null) {
    for (const k of Object.keys(raw).slice(0, 12)) {
      const v = field(raw, k);
      if (typeof v === "number" || typeof v === "boolean") params[k] = String(v);
      else if (typeof v === "string") params[k] = v.slice(0, 300);
    }
  }
  return { key: typeof key === "string" && key.length <= 80 ? key : "", params };
}

const WORDING: Readonly<Record<string, (p: Params) => string>> = {
  "native.enabled_on": () => t("ui.wire.native_enabled_on"),
  "native.enabled_off": () => t("ui.wire.native_enabled_off"),
  "native.credential_ok": () => t("ui.wire.native_credential_ok"),
  "native.credential_missing": () => t("ui.wire.native_credential_missing"),
  "native.route_ok": () => t("ui.wire.native_route_ok"),
  "native.route_missing": () => t("ui.wire.native_route_missing"),
  "web.enabled_on": (p) => t("ui.wire.web_enabled_on", { label: p["label"] ?? "" }),
  "web.enabled_off": (p) => {
    const a = { label: p["label"] ?? "", host: p["host"] ?? "", provider: p["provider"] ?? "" };
    if (p["terms"] === "unclear") return t("ui.wire.web_enabled_off_unclear", a);
    if (p["terms"] === "prohibited") return t("ui.wire.web_enabled_off_prohibited", a);
    return t("ui.wire.web_enabled_off_permitted", a);
  },
  "web.unchecked": () => t("ui.wire.web_unchecked"),
  "web.browser_not_needed": () => t("ui.wire.web_browser_not_needed"),
  "web.not_checked_no_connector": () => t("ui.wire.web_not_checked_no_connector"),
  "web.not_checked_browser": () => t("ui.wire.web_not_checked_browser"),
  "web.connector_name_missing": (p) => t("ui.wire.web_connector_name_missing", { site: p["site"] ?? "" }),
  "web.browser_shutting_down": () => t("ui.wire.web_browser_shutting_down"),
  "web.browser_unavailable": (p) => t("ui.wire.web_browser_unavailable", { reason: p["reason"] ?? "" }),
  "web.browser_camoufox_missing": () => t("ui.wire.web_browser_camoufox_missing"),
  "web.browser_chrome_missing": () => t("ui.wire.web_browser_chrome_missing"),
  "web.browser_ok": () => t("ui.wire.web_browser_ok"),
  "web.signed_in_challenge": (p) => t("ui.wire.web_signed_in_challenge", { site: p["site"] ?? "" }),
  "web.signed_in_no": (p) => t("ui.wire.web_signed_in_no", { site: p["site"] ?? "", reason: p["reason"] ?? "", label: p["label"] ?? "" }),
  "web.signed_in_no_account": (p) => t("ui.wire.web_signed_in_no_account", { site: p["site"] ?? "", reason: p["reason"] ?? "", label: p["label"] ?? "", account: p["account"] ?? "" }),
  "web.signed_in_ok": (p) => t("ui.wire.web_signed_in_ok", { site: p["site"] ?? "" }),
  "web.connector_unchecked_signin": (p) => t("ui.wire.web_connector_unchecked_signin", { site: p["site"] ?? "" }),
  "web.connector_verified": (p) => t("ui.wire.web_connector_verified", { name: p["name"] ?? "", surface: p["surface"] ?? "" }),
  "web.connector_not_found": (p) => t("ui.wire.web_connector_not_found", { name: p["name"] ?? "", site: p["site"] ?? "", setup: connectorSetup(p["backend"]) }),
  "web.connector_ambiguous": (p) => t("ui.wire.web_connector_ambiguous", { name: p["name"] ?? "" }),
  "web.connector_unknown": (p) => t("ui.wire.web_connector_unknown", { name: p["name"] ?? "", reason: p["reason"] ?? "" }),
  "web.provider_approval": (p) => t("ui.wire.web_provider_approval", { site: p["site"] ?? "" }),
  "storage.damaged_not_moved": () => t("ui.wire.storage_damaged_not_moved"),
  "storage.reset": () => t("ui.wire.storage_reset"),
  "storage.recreate_failed": () => t("ui.wire.storage_recreate_failed"),
  "storage.newer": (p) => t("ui.wire.storage_newer", { schema: p["schema"] ?? "" }),
  "storage.open_failed": () => t("ui.wire.storage_open_failed"),
  "storage.manager_failed": () => t("ui.wire.storage_manager_failed"),
  "storage.open": () => t("ui.wire.storage_open"),
  "oauth.https_required": () => t("ui.wire.oauth_https_required"),
  "oauth.reachable_ok": () => t("ui.wire.oauth_reachable_ok"),
  "oauth.reachable_error": (p) => t("ui.wire.oauth_reachable_error", { error: p["error"] ?? "" }),
  "oauth.resource": () => t("ui.wire.oauth_resource"),
  "oauth.authorization_server": () => t("ui.wire.oauth_authorization_server"),
  "oauth.issuer": () => t("ui.wire.oauth_issuer"),
  "oauth.pkce": () => t("ui.wire.oauth_pkce"),
  "oauth.issuer_error": (p) => t("ui.wire.oauth_issuer_error", { error: p["error"] ?? "" }),
  "oauth.unauthenticated": () => t("ui.wire.oauth_unauthenticated"),
  "oauth.connection_failed": () => t("ui.wire.oauth_connection_failed"),
};

/** Where the owner connects the CodeMCP connector, per web backend. */
function connectorSetup(backend: string | undefined): string {
  if (backend === "claude-web") return t("ui.wire.setup_claude");
  if (backend === "gemini-web") return t("ui.wire.setup_gemini");
  return t("ui.wire.setup_chatgpt");
}

/** The sentence of a coded message in the language of the editor; the gateway's English when the code is unknown. */
export function codedText(c: Coded): string {
  const word = Object.hasOwn(WORDING, c.key) ? WORDING[c.key] : undefined;
  return word === undefined ? c.detail : word(c.params);
}

/** The text of a storage condition of the managed runtime: its code when the gateway sent one, else its English sentence. */
export function storageText(text: string, key: string | undefined, params: Params | undefined): string {
  return key === undefined ? text : codedText({ key, params: params ?? {}, detail: text });
}
