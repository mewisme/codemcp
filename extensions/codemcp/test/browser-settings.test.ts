import { describe, expect, it } from "vitest";
import { chooseBackend, chooseInstalledBrowser, disableInstalled, rescan, testBackend, type BrowserSettingsDeps } from "../src/ui/browser-settings.js";

function harness(opts: { candidates?: unknown[]; probe?: Record<string, unknown>; answers?: { pick?: string; confirms?: boolean[] }; settings?: Record<string, unknown> } = {}) {
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const updates: [string, unknown][] = [];
  const messages: string[] = [];
  const confirms = [...(opts.answers?.confirms ?? [true, true])];
  const settings: Record<string, unknown> = { ...opts.settings };
  const d: BrowserSettingsDeps = {
    gateway: async (method, payload) => {
      calls.push({ method, payload });
      if (method === "browser.detect") return { candidates: opts.candidates ?? [] };
      if (method === "browser.probe") return opts.probe ?? { ok: true, path: "/x/chrome", id: "chrome-1" };
      if (method === "browser.test") return opts.probe ?? { adapter: "integrated", ok: true };
      return {};
    },
    setting: <T>(key: string) => settings[key] as T | undefined,
    update: async (key, value) => { updates.push([key, value]); settings[key] = value; },
    ui: {
      pick: async (items) => opts.answers?.pick ?? items[0]?.key,
      confirm: async (m) => { messages.push(`confirm:${m}`); return confirms.shift() ?? false; },
      info: (m) => messages.push(`info:${m}`),
      warn: (m) => messages.push(`warn:${m}`),
    },
  };
  return { d, calls, updates, messages };
}

const chrome = { id: "chrome-1", vendor: "chrome", name: "Google Chrome", trust: "system", version: "131.0.1.2", selected: false, probe: { state: "unprobed" } };
const portable = { id: "custom-9", vendor: "custom", name: "Chromium-based browser", trust: "user-writable", version: null, selected: false, probe: { state: "unprobed" } };

describe("browser settings", () => {
  it("does nothing when no browser is installed and never changes a setting", async () => {
    const h = harness({ candidates: [] });
    expect(await chooseInstalledBrowser(h.d)).toBe(false);
    expect(h.updates).toEqual([]);
    expect(h.messages[0]).toMatch(/no installed Chromium-based browser/);
    expect(h.calls.map((c) => c.method)).toEqual(["browser.detect"]);
  });

  it("probes a system browser, asks before turning installed browsers on, then selects it", async () => {
    const h = harness({ candidates: [chrome] });
    expect(await chooseInstalledBrowser(h.d)).toBe(true);
    expect(h.calls.map((c) => c.method)).toEqual(["browser.detect", "browser.probe"]);
    expect(h.calls[1]?.payload).toEqual({ id: "chrome-1", consent: false });
    expect(h.updates).toEqual([["browser.external.executablePath", "/x/chrome"], ["browser.external.enabled", true]]);
  });

  it("asks for consent before running a program in a writable location and stops when it is refused", async () => {
    const h = harness({ candidates: [portable], answers: { confirms: [false] } });
    expect(await chooseInstalledBrowser(h.d)).toBe(false);
    expect(h.calls.map((c) => c.method)).toEqual(["browser.detect"]);
    expect(h.updates).toEqual([]);
    const ok = harness({ candidates: [portable], answers: { confirms: [true, true] } });
    expect(await chooseInstalledBrowser(ok.d)).toBe(true);
    expect(ok.calls[1]?.payload).toEqual({ id: "custom-9", consent: true });
  });

  it("does not select a browser that failed its probe, and does not enable anything", async () => {
    const h = harness({ candidates: [chrome], probe: { ok: false, reason: "the browser exited during startup" } });
    expect(await chooseInstalledBrowser(h.d)).toBe(false);
    expect(h.updates).toEqual([]);
    expect(h.messages.some((m) => m.startsWith("warn:") && m.includes("exited during startup"))).toBe(true);
  });

  it("does not turn anything on when the user declines the final question", async () => {
    const h = harness({ candidates: [chrome], answers: { confirms: [false] } });
    expect(await chooseInstalledBrowser(h.d)).toBe(false);
    expect(h.updates).toEqual([]);
  });

  it("refuses to make the installed browser the backend while it is off, and switches back when it is turned off", async () => {
    const h = harness({ answers: { pick: "external" } });
    expect(await chooseBackend(h.d)).toBe(false);
    expect(h.updates).toEqual([]);
    const on = harness({ answers: { pick: "external" }, settings: { "browser.external.enabled": true } });
    expect(await chooseBackend(on.d)).toBe(true);
    expect(on.updates).toEqual([["browser.backend", "external"]]);
    await disableInstalled(on.d);
    expect(on.updates.slice(1)).toEqual([["browser.external.enabled", false], ["browser.backend", "integrated"]]);
  });

  it("reports a failed test without hiding the reason and never leaks a path", async () => {
    const h = harness({ probe: { adapter: "external", ok: false, message: "no usable installed browser is selected in Settings" } });
    const r = await testBackend(h.d);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/installed browser is not usable: no usable installed browser/);
    expect((await rescan(harness({ candidates: ["junk", null, { id: 5 }] }).d))).toEqual([]);
  });
});
