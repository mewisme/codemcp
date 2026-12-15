/**
 * The user's browser choices: which backend, whether an installed browser may be used and which one.
 *
 * Every step that starts a program is an explicit user action here, behind a confirmation that names what will happen.
 * Nothing in this module starts a browser by itself and nothing picks one for the user.
 */
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";

export interface BrowserSettingsUi {
  /** Shows a list; resolves to the chosen item's key, or undefined when dismissed. */
  pick(items: { key: string; label: string; description?: string; detail?: string }[], placeholder: string): Promise<string | undefined>;
  /** A yes/no Quick Pick with one confirming button (Cancel is the default); true only when the user confirmed. */
  confirm(message: string, detail: string, button: string): Promise<boolean>;
  info(message: string): void;
  warn(message: string): void;
}

export interface BrowserSettingsDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  setting<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
  ui: BrowserSettingsUi;
}

interface Candidate {
  id: string;
  vendor: string;
  name: string;
  trust: string;
  version: string | null;
  selected: boolean;
  probe: { state: string; reason?: string | null | undefined; product?: string | null | undefined };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function candidates(reply: Record<string, unknown>): Candidate[] {
  const raw = reply["candidates"];
  if (!Array.isArray(raw)) return [];
  const out: Candidate[] = [];
  for (const c of raw as unknown[]) {
    if (typeof c !== "object" || c === null) continue;
    const id = str(Reflect.get(c, "id"));
    if (!id) continue;
    const probe: unknown = Reflect.get(c, "probe");
    out.push({
      id,
      vendor: str(Reflect.get(c, "vendor")) ?? "custom",
      name: str(Reflect.get(c, "name")) ?? "Browser",
      trust: str(Reflect.get(c, "trust")) ?? "user-writable",
      version: str(Reflect.get(c, "version")) ?? null,
      selected: Reflect.get(c, "selected") === true,
      probe: typeof probe === "object" && probe !== null ? { state: str(Reflect.get(probe, "state")) ?? "unprobed", reason: str(Reflect.get(probe, "reason")), product: str(Reflect.get(probe, "product")) } : { state: "unprobed" },
    });
  }
  return out;
}

export function describeCandidate(c: Candidate): { label: string; description: string } {
  const where = c.trust === "system" ? t("ui.browser_settings.system_install") : t("ui.browser_settings.user_writable_location");
  const state = c.probe.state === "ok" ? t("ui.browser_settings.devtools_probe_passed") : c.probe.state === "failed" ? t("ui.browser_settings.probe_failed", { detail: c.probe.reason ?? t("common.unknown") }) : t("ui.browser_settings.not_probed_yet");
  return { label: `${c.name}${c.version ? ` ${c.version}` : ""}${c.selected ? `  ${t("ui.browser_settings.selected")}` : ""}`, description: `${where} · ${state}` };
}

/** Lists the installed browsers the gateway found (nothing is started). */
export async function rescan(d: BrowserSettingsDeps): Promise<Candidate[]> {
  return candidates(await d.gateway("browser.detect", {}));
}

/**
 * Lets the user choose an installed browser: it is probed (started once in a private profile) before it can be selected,
 * a program in a user-writable location needs an extra confirmation, and turning installed browsers on is a separate,
 * explicit confirmation that says what will be started and where its profile lives.
 */
export async function chooseInstalledBrowser(d: BrowserSettingsDeps): Promise<boolean> {
  const list = await rescan(d);
  if (list.length === 0) {
    d.ui.warn(t("ui.browser_settings.codemcp_found_no_installed_chromium_based"));
    return false;
  }
  const key = await d.ui.pick(
    list.map((c) => ({ key: c.id, ...describeCandidate(c), detail: c.vendor })),
    t("ui.browser_settings.choose_the_installed_browser_codemcp_may"),
  );
  const chosen = list.find((c) => c.id === key);
  if (!chosen) return false;
  let consent = false;
  if (chosen.trust !== "system") {
    consent = await d.ui.confirm(
      t("ui.browser_settings.run_once_to_test_it", { name: chosen.name }),
      t("ui.browser_settings.this_program_is_in_a_location"),
      t("ui.browser_settings.test_it"),
    );
    if (!consent) return false;
  }
  const result = await d.gateway("browser.probe", { id: chosen.id, consent });
  if (result["ok"] !== true) {
    d.ui.warn(t("ui.browser_settings.cannot_be_used", { name: chosen.name, used: sanitizeDiagnostic(str(result["reason"]) ?? t("ui.browser_settings.the_devtools_probe_failed")) }));
    return false;
  }
  const path = str(result["path"]);
  if (!path) return false;
  const go = await d.ui.confirm(
    t("ui.browser_settings.let_codemcp_start", { name: chosen.name }),
    t("ui.browser_settings.installed_browsers_are_off_by_default"),
    t("ui.browser_settings.use_this_browser"),
  );
  if (!go) return false;
  await d.update("browser.external.executablePath", path);
  await d.update("browser.external.enabled", true);
  d.ui.info(t("ui.browser_settings.codemcp_will_use_when_the_installed", { name: chosen.name }));
  return true;
}

/** Chooses between the Integrated Browser and the installed browser as the backend for new sessions. */
export async function chooseBackend(d: BrowserSettingsDeps): Promise<boolean> {
  const current = d.setting<string>("browser.backend") ?? "camoufox";
  const key = await d.ui.pick(
    [
      { key: "camoufox", label: t("forms.registry.camoufox_installed_by_codemcp"), description: current === "camoufox" ? t("ui.browser_settings.current_default") : t("ui.browser_settings.default"), detail: t("ui.managed.camoufox_browser_detail") },
      { key: "integrated", label: t("forms.registry.integrated_browser_in_the_editor_deprecated"), description: current === "integrated" ? t("ui.browser_settings.current") : "", detail: t("ui.browser_settings.the_editor_s_own_browser_tab") },
      { key: "external", label: t("forms.registry.installed_browser_deprecated"), description: current === "external" ? t("ui.browser_settings.current") : t("ui.browser_settings.off_until_you_choose_one_label"), detail: t("ui.browser_settings.a_chromium_based_browser_you_enabled") },
    ],
    t("ui.browser_settings.which_browser_should_codemcp_use"),
  );
  if (key !== "camoufox" && key !== "integrated" && key !== "external") return false;
  if (key === "external" && !(d.setting<boolean>("browser.external.enabled") ?? false)) {
    d.ui.warn(t("ui.browser_settings.installed_browsers_are_off_use_choose"));
    return false;
  }
  await d.update("browser.backend", key);
  return true;
}

/** The user's Test action: opens and closes one throw-away connection on the chosen backend and says what happened. */
export async function testBackend(d: BrowserSettingsDeps): Promise<{ ok: boolean; message: string }> {
  const r = await d.gateway("browser.test", {});
  const adapter = str(r["adapter"]) ?? "browser";
  if (r["ok"] === true) {
    const message = adapter === "integrated" ? t("ui.browser_settings.the_integrated_browser_opened_and_closed") : t("ui.browser_settings.the_installed_browser_opened_and_closed");
    d.ui.info(message);
    return { ok: true, message };
  }
  const message = t("ui.browser_settings.the_is_not_usable", { value: adapter === "integrated" ? t("common.integrated_browser") : t("ui.browser_settings.installed_browser"), usable: sanitizeDiagnostic(str(r["message"]) ?? t("ui.browser_settings.unknown_reason")) });
  d.ui.warn(message);
  return { ok: false, message };
}

/** Turns installed browsers off (no confirmation needed to stop allowing something). */
export async function disableInstalled(d: BrowserSettingsDeps): Promise<void> {
  await d.update("browser.external.enabled", false);
  if ((d.setting<string>("browser.backend") ?? "camoufox") === "external") await d.update("browser.backend", "camoufox");
}
