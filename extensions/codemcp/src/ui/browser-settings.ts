/** The user's Test action for the browser tools: one throw-away Camoufox session is opened and closed and the result is said plainly. */
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";

export interface BrowserSettingsDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: { info(message: string): void; warn(message: string): void };
}

export async function testBackend(d: BrowserSettingsDeps): Promise<{ ok: boolean; message: string }> {
  const r = await d.gateway("browser.test", {});
  if (r["ok"] === true) {
    const message = t("ui.browser_settings.camoufox_opened_and_closed");
    d.ui.info(message);
    return { ok: true, message };
  }
  const reason = typeof r["message"] === "string" ? r["message"] : t("ui.browser_settings.unknown_reason");
  const message = t("ui.browser_settings.camoufox_is_not_usable", { reason: sanitizeDiagnostic(reason) });
  d.ui.warn(message);
  return { ok: false, message };
}
