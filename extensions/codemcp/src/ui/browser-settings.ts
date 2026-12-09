/**
 * The user's browser choices: which backend, whether an installed browser may be used and which one.
 *
 * Every step that starts a program is an explicit user action here, behind a confirmation that names what will happen.
 * Nothing in this module starts a browser by itself and nothing picks one for the user.
 */
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { tr } from "../i18n.js";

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
  const where = c.trust === "system" ? tr("system install") : tr("user-writable location");
  const state = c.probe.state === "ok" ? tr("DevTools probe passed") : c.probe.state === "failed" ? tr("probe failed: {0}", c.probe.reason ?? tr("unknown")) : tr("not probed yet");
  return { label: `${c.name}${c.version ? ` ${c.version}` : ""}${c.selected ? `  ${tr("(selected)")}` : ""}`, description: `${where} · ${state}` };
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
    d.ui.warn(tr("CodeMCP found no installed Chromium-based browser. You can still use the editor's Integrated Browser."));
    return false;
  }
  const key = await d.ui.pick(
    list.map((c) => ({ key: c.id, ...describeCandidate(c), detail: c.vendor })),
    tr("Choose the installed browser CodeMCP may start (it is tested first)"),
  );
  const chosen = list.find((c) => c.id === key);
  if (!chosen) return false;
  let consent = false;
  if (chosen.trust !== "system") {
    consent = await d.ui.confirm(
      tr("Run {0} once to test it?", chosen.name),
      tr("This program is in a location your own processes can modify. CodeMCP will start it once, headless, in a throw-away profile to see whether it can be driven, then stop it."),
      tr("Test it"),
    );
    if (!consent) return false;
  }
  const result = await d.gateway("browser.probe", { id: chosen.id, consent });
  if (result["ok"] !== true) {
    d.ui.warn(tr("{0} cannot be used: {1}", chosen.name, sanitizeDiagnostic(str(result["reason"]) ?? tr("the DevTools probe failed"))));
    return false;
  }
  const path = str(result["path"]);
  if (!path) return false;
  const go = await d.ui.confirm(
    tr("Let CodeMCP start {0}?", chosen.name),
    tr("Installed browsers are off by default. If you continue, CodeMCP may start this browser with its own private profile when you ask it to (never your normal profile, never because the Integrated Browser failed). You can turn this off any time in Settings."),
    tr("Use this browser"),
  );
  if (!go) return false;
  await d.update("browser.external.executablePath", path);
  await d.update("browser.external.enabled", true);
  d.ui.info(tr("CodeMCP will use {0} when the installed browser is selected as the backend.", chosen.name));
  return true;
}

/** Chooses between the Integrated Browser and the installed browser as the backend for new sessions. */
export async function chooseBackend(d: BrowserSettingsDeps): Promise<boolean> {
  const current = d.setting<string>("browser.backend") ?? "integrated";
  const key = await d.ui.pick(
    [
      { key: "integrated", label: tr("Integrated Browser"), description: current === "integrated" ? tr("current · default") : tr("default"), detail: tr("The editor's own browser tab. Needs a VS Code that ships it.") },
      { key: "external", label: tr("Installed browser"), description: current === "external" ? tr("current") : tr("off until you choose one"), detail: tr("A Chromium-based browser you enabled and selected. Never used as a fallback.") },
    ],
    tr("Which browser should CodeMCP use?"),
  );
  if (key !== "integrated" && key !== "external") return false;
  if (key === "external" && !(d.setting<boolean>("browser.external.enabled") ?? false)) {
    d.ui.warn(tr("Installed browsers are off. Use “Choose Installed Browser…” first; nothing is started until you do."));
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
    const message = adapter === "integrated" ? tr("The Integrated Browser opened and closed a test tab.") : tr("The installed browser opened and closed a test tab.");
    d.ui.info(message);
    return { ok: true, message };
  }
  const message = tr("The {0} is not usable: {1}", adapter === "integrated" ? tr("Integrated Browser") : tr("installed browser"), sanitizeDiagnostic(str(r["message"]) ?? tr("unknown reason")));
  d.ui.warn(message);
  return { ok: false, message };
}

/** Turns installed browsers off (no confirmation needed to stop allowing something). */
export async function disableInstalled(d: BrowserSettingsDeps): Promise<void> {
  await d.update("browser.external.enabled", false);
  if ((d.setting<string>("browser.backend") ?? "integrated") === "external") await d.update("browser.backend", "integrated");
}
