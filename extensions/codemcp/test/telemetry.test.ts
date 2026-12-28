import { describe, expect, it } from "vitest";
import {
  assetEvent, backgroundEvent, bootstrapEvent, channelOf, clipUtf8, configurePayload, consentGate, installEvent, modeOf, parseBuiltReport, platformFeature, reportFileName, reviewText, telemetryRequest,
} from "../src/ui/telemetry.js";
import type { CompanionState } from "../src/ui/status.js";

const connected = (native: "loaded" | "unavailable"): CompanionState =>
  ({ state: "connected", hello: { native: native === "loaded" ? { state: "loaded", version: "1" } : { state: "unavailable", reason: "x" } } } as unknown as CompanionState);

describe("what waits for the telemetry question", () => {
  const gate = (answer: boolean, pending = true) => {
    const done: string[] = [];
    let asked = !pending;
    const run = consentGate({
      pending: () => !asked,
      ask: async () => { done.push("asked"); await Promise.resolve(); asked = true; return answer; },
      enable: async () => { done.push("enabled"); },
      release: () => { done.push("sent"); },
    });
    return { done, run };
  };

  it("is sent only after the agreement has reached the gateway", async () => {
    const g = gate(true);
    const first = g.run();
    await g.run(); // another answer of the gateway while the question is open
    await first;
    expect(g.done).toEqual(["asked", "enabled"]);
    await g.run(); // the gateway's answer to the changed setting
    expect(g.done).toEqual(["asked", "enabled", "sent"]);
  });

  it("goes on as before when the owner refuses or had already answered", async () => {
    const refused = gate(false);
    await refused.run();
    expect(refused.done).toEqual(["asked", "sent"]);
    const answered = gate(true, false);
    await answered.run();
    expect(answered.done).toEqual(["sent"]);
  });
});

describe("a long report description", () => {
  it("is cut to the byte limit between characters", () => {
    const text = "ế".repeat(1500);
    expect(clipUtf8(text, 2000)).toBe("ế".repeat(666));
    expect(clipUtf8("a😀b", 4)).toBe("a");
    expect(clipUtf8("short", 2000)).toBe("short");
  });
});

describe("telemetry window logic", () => {
  it("maps the remote name to the service's modes", () => {
    expect(modeOf(undefined)).toBe("local");
    expect(modeOf("wsl")).toBe("wsl");
    expect(modeOf("ssh-remote")).toBe("ssh");
    expect(modeOf("dev-container")).toBe("container");
    expect(modeOf("codespaces")).toBe("container");
    expect(modeOf("something-else")).toBe("ssh");
  });

  it("tells insiders from stable", () => {
    expect(channelOf("1.97.0-insider")).toBe("insiders");
    expect(channelOf("1.96.2")).toBe("stable");
  });

  it("sends the install id only while the owner agrees", () => {
    const base = { anonymousId: "id-1", version: "1.90.0", remoteName: undefined, osRelease: "10.0.26200" };
    expect(configurePayload({ ...base, enabled: true })["anonymousId"]).toBe("id-1");
    const off = configurePayload({ ...base, enabled: false });
    expect(off["enabled"]).toBe(false);
    expect("anonymousId" in off).toBe(false);
  });

  it("only asks while nothing was chosen, and sends a refusal of the editor itself", () => {
    const base = { enabled: false, anonymousId: "", version: "1.90.0", remoteName: undefined, osRelease: "10" };
    expect(telemetryRequest({ ...base, chosen: false, editorAllows: true }, "attach")).toEqual({ method: "telemetry.status", payload: {} });
    expect(telemetryRequest({ ...base, chosen: false, editorAllows: false }, "attach")).toMatchObject({ method: "telemetry.configure", payload: { enabled: false, onAttach: true } });
    expect(telemetryRequest({ ...base, chosen: true, editorAllows: true }, "change").payload).not.toHaveProperty("onAttach");
  });

  it("counts an install once per version and names only the platform", () => {
    expect(installEvent(undefined, "0.4.0", "win32", "x64")).toEqual({ name: "install.completed", feature: "win32-x64", success: true });
    expect(installEvent("0.4.0", "0.4.0", "win32", "x64")).toBeUndefined();
    expect(installEvent("0.3.0", "0.4.0", "linux", "arm64")?.feature).toBe("linux-arm64");
    expect(platformFeature("Weird OS", "x 64")).toBe("weird-os-x-64");
  });

  it("reports the first answer of the workspace companion, and nothing while it connects", () => {
    expect(bootstrapEvent({ state: "connecting" })).toBeUndefined();
    expect(bootstrapEvent(connected("loaded"))).toEqual({ name: "integration.bootstrap.completed", feature: "native", success: true });
    expect(bootstrapEvent(connected("unavailable"))).toMatchObject({ success: false, code: "unavailable", feature: "native" });
    expect(bootstrapEvent({ state: "incompatible", reason: "a path C:\\x" })).toMatchObject({ feature: "bridge", success: false, code: "unsupported" });
    expect(bootstrapEvent({ state: "missing", reason: "r" })?.code).toBe("unavailable");
    // The reason text never travels.
    expect(JSON.stringify(bootstrapEvent({ state: "missing", reason: "secret path" }))).not.toContain("secret");
  });

  it("counts where the browser program install ended, with a closed code and no progress ticks", () => {
    expect(assetEvent("camoufox", { state: "ready" })).toEqual({ name: "integration.bootstrap.completed", feature: "camoufox", success: true });
    expect(assetEvent("camoufox", { state: "downloading", progress: { done: 1 } })).toBeUndefined();
    expect(assetEvent("camoufox", { state: "verifying" })).toBeUndefined();
    expect(assetEvent("camoufox", { state: "failed", error: { code: "network" } })).toMatchObject({ success: false, code: "unavailable" });
    expect(assetEvent("camoufox", { state: "failed", error: { code: "digest_mismatch" } })?.code).toBe("internal");
    // a failed or cancelled update leaves the installed version ready
    expect(assetEvent("camoufox", { state: "ready", error: { code: "smoke_failed" } })).toMatchObject({ success: false, code: "internal" });
    expect(assetEvent("camoufox", { state: "ready", error: { code: "cancelled" } })).toBeUndefined();
    expect(assetEvent("camoufox", { state: "ready", offline: true, error: { code: "network" } })).toMatchObject({ success: true });
    expect(assetEvent("Bad Id", { state: "ready" })).toBeUndefined();
  });

  it("notes a lost gateway link or workspace host, once per change", () => {
    const up = { link: "attached", companion: "connected" } as const;
    expect(backgroundEvent(up, { ...up, link: "reconnecting" })).toMatchObject({ feature: "gateway.reconnecting", success: false });
    expect(backgroundEvent(up, { ...up, link: "failed" })?.feature).toBe("gateway.failed");
    expect(backgroundEvent({ ...up, link: "failed" }, { ...up, link: "failed" })).toBeUndefined();
    expect(backgroundEvent(up, { ...up, companion: "disconnected" })?.feature).toBe("host.disconnected");
    expect(backgroundEvent(up, { ...up, link: "stopped" })).toBeUndefined();
  });

  it("reads a built report strictly and shows every file in full", () => {
    const built = { bundleId: "ab12cd34ef56", sizeBytes: 2048, files: [{ name: "manifest.json", text: "{}" }, { name: "events.txt", text: "a\nb" }], zipBase64: "AAAA", reportsAvailable: true };
    const report = parseBuiltReport(built);
    expect(report?.reportsAvailable).toBe(true);
    expect(reviewText(report!)).toBe("=== manifest.json ===\n{}\n\n=== events.txt ===\na\nb");
    expect(parseBuiltReport({ ...built, files: [{ name: 1, text: "x" }] })).toBeUndefined();
    expect(parseBuiltReport({ ...built, zipBase64: undefined })).toBeUndefined();
    expect(parseBuiltReport(null)).toBeUndefined();
    expect(parseBuiltReport({ ...built, reportsAvailable: "yes" })?.reportsAvailable).toBe(false);
    expect(reportFileName("ab12/../cd34ef56")).toBe("codemcp-report-ab12cd34.zip");
  });
});
