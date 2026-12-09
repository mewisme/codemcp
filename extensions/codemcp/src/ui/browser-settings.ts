/**
 * The user's browser choices: which backend, whether an installed browser may be used and which one.
 *
 * Every step that starts a program is an explicit user action here, behind a confirmation that names what will happen.
 * Nothing in this module starts a browser by itself and nothing picks one for the user.
 */
import { sanitizeDiagnostic } from "@codemcp/protocol";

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
  const where = c.trust === "system" ? "system install" : "user-writable location";
  const state = c.probe.state === "ok" ? "DevTools probe passed" : c.probe.state === "failed" ? `probe failed: ${c.probe.reason ?? "unknown"}` : "not probed yet";
  return { label: `${c.name}${c.version ? ` ${c.version}` : ""}${c.selected ? "  (selected)" : ""}`, description: `${where} · ${state}` };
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
    d.ui.warn("CodeMCP found no installed Chromium-based browser. You can still use the editor's Integrated Browser.");
    return false;
  }
  const key = await d.ui.pick(
    list.map((c) => ({ key: c.id, ...describeCandidate(c), detail: c.vendor })),
    "Choose the installed browser CodeMCP may start (it is tested first)",
  );
  const chosen = list.find((c) => c.id === key);
  if (!chosen) return false;
  let consent = false;
  if (chosen.trust !== "system") {
    consent = await d.ui.confirm(
      `Run ${chosen.name} once to test it?`,
      "This program is in a location your own processes can modify. CodeMCP will start it once, headless, in a throw-away profile to see whether it can be driven, then stop it.",
      "Test it",
    );
    if (!consent) return false;
  }
  const result = await d.gateway("browser.probe", { id: chosen.id, consent });
  if (result["ok"] !== true) {
    d.ui.warn(`${chosen.name} cannot be used: ${sanitizeDiagnostic(str(result["reason"]) ?? "the DevTools probe failed")}`);
    return false;
  }
  const path = str(result["path"]);
  if (!path) return false;
  const go = await d.ui.confirm(
    `Let CodeMCP start ${chosen.name}?`,
    "Installed browsers are off by default. If you continue, CodeMCP may start this browser with its own private profile when you ask it to (never your normal profile, never because the Integrated Browser failed). You can turn this off any time in Settings.",
    "Use this browser",
  );
  if (!go) return false;
  await d.update("browser.external.executablePath", path);
  await d.update("browser.external.enabled", true);
  d.ui.info(`CodeMCP will use ${chosen.name} when the installed browser is selected as the backend.`);
  return true;
}

/** Chooses between the Integrated Browser and the installed browser as the backend for new sessions. */
export async function chooseBackend(d: BrowserSettingsDeps): Promise<boolean> {
  const current = d.setting<string>("browser.backend") ?? "integrated";
  const key = await d.ui.pick(
    [
      { key: "integrated", label: "Integrated Browser", description: current === "integrated" ? "current · default" : "default", detail: "The editor's own browser tab. Needs a VS Code that ships it." },
      { key: "external", label: "Installed browser", description: current === "external" ? "current" : "off until you choose one", detail: "A Chromium-based browser you enabled and selected. Never used as a fallback." },
    ],
    "Which browser should CodeMCP use?",
  );
  if (key !== "integrated" && key !== "external") return false;
  if (key === "external" && !(d.setting<boolean>("browser.external.enabled") ?? false)) {
    d.ui.warn("Installed browsers are off. Use “Choose Installed Browser…” first; nothing is started until you do.");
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
    const message = `The ${adapter === "integrated" ? "Integrated Browser" : "installed browser"} opened and closed a test tab.`;
    d.ui.info(message);
    return { ok: true, message };
  }
  const message = `The ${adapter === "integrated" ? "Integrated Browser" : "installed browser"} is not usable: ${sanitizeDiagnostic(str(r["message"]) ?? "unknown reason")}`;
  d.ui.warn(message);
  return { ok: false, message };
}

/** Turns installed browsers off (no confirmation needed to stop allowing something). */
export async function disableInstalled(d: BrowserSettingsDeps): Promise<void> {
  await d.update("browser.external.enabled", false);
  if ((d.setting<string>("browser.backend") ?? "integrated") === "external") await d.update("browser.backend", "integrated");
}
