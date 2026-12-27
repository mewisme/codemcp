// The wording of what the gateway reports as a code. An OAuth check arrives as
// `{key, params, detail}`: `key` is a stable code (`oauth.issuer`), `params` its named string values, `detail` the English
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

/** The sentence of a coded message in the language of the editor; the gateway's English when the code is unknown. */
export function codedText(c: Coded): string {
  const word = Object.hasOwn(WORDING, c.key) ? WORDING[c.key] : undefined;
  return word === undefined ? c.detail : word(c.params);
}
