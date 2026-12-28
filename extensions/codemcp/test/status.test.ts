import { describe, expect, it } from "vitest";
import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "../src/ui/coordination.js";
import { workspaceSummary } from "../src/ui/presentation/selectors.js";
import { computeOverall, type Snapshot } from "../src/ui/status.js";

const hello = (native: HelloResult["native"]): HelloResult => ({ componentVersion: "0.1.0", protocolVersion: 1, remoteName: null, platform: "win32", arch: "x64", native });
const view = (over: Partial<CoordinationView> = {}): CoordinationView => ({
  state: "none", role: "nobody", holderLabel: null, generation: 0, blockedReason: null, windows: [], youId: "me", ...over,
});
const snap = (over: Partial<Snapshot>): Snapshot => ({
  componentVersion: "0.1.0", protocolVersion: 1, windowInstanceId: "me",
  companion: { state: "connected", hello: hello({ state: "loaded", version: "0.1.0" }) },
  link: { state: "attached", owner: true, gatewayVersion: "0.1.0", pid: 1 }, coordination: view(), ...over,
});

describe("computeOverall never reports healthier than reality", () => {
  it("connected with nobody active is ok and says so", () =>
    expect(computeOverall(snap({}))).toMatchObject({ severity: "ok", label: "no active workspace" }));
  it("holder, other window, transferring and blocked are distinct", () => {
    expect(computeOverall(snap({ coordination: view({ state: "active", role: "holder" }) })).label).toBe("active here");
    expect(computeOverall(snap({ coordination: view({ state: "active", role: "other", holderLabel: "proj" }) }))).toMatchObject({ label: "inactive", detail: expect.stringContaining("proj") });
    expect(computeOverall(snap({ coordination: view({ state: "transferring", role: "holder" }) })).severity).toBe("pending");
    expect(computeOverall(snap({ coordination: view({ state: "blocked", role: "nobody", blockedReason: "holderLost" }) }))).toMatchObject({ severity: "error", label: expect.stringContaining("blocked") });
  });
  it("missing companion is an error with a clear label", () =>
    expect(computeOverall(snap({ companion: { state: "missing", reason: "x" } }))).toMatchObject({ severity: "error", label: "workspace companion missing" }));
  it("version skew is an error", () =>
    expect(computeOverall(snap({ companion: { state: "incompatible", reason: "x" } })).label).toBe("version mismatch"));
  it("unavailable native module is degraded, not connected", () =>
    expect(computeOverall(snap({ companion: { state: "connected", hello: hello({ state: "unavailable", reason: "r" }) } }))).toMatchObject({ severity: "warn" }));
  it("a blocked or waiting lease beats the native module, which has nothing to reconcile", () => {
    const native = { companion: { state: "connected", hello: hello({ state: "unavailable", reason: "r" }) } } as const;
    expect(computeOverall(snap({ ...native, coordination: view({ state: "blocked", blockedReason: "holderLost" }) }))).toMatchObject({ severity: "error", label: expect.stringContaining("blocked") });
    expect(computeOverall(snap({ ...native, coordination: view({ state: "transferring", role: "holder" }) })).label).toBe("handing off");
  });
  it("an active window whose tool calls cannot run is not called active and fine", () => {
    const host = snap({ coordination: view({ state: "active", role: "holder", problem: { what: "host", reason: "still stopping (terminal t1)" } }) });
    expect(computeOverall(host)).toMatchObject({ severity: "warn", label: "active here, not ready", detail: expect.stringContaining("terminal t1") });
    expect(workspaceSummary(host)).toMatchObject({ health: "degraded", detail: expect.stringContaining("terminal t1") });
    expect(computeOverall(snap({ coordination: view({ problem: { what: "folders", reason: "too many folders" } }) }))).toMatchObject({ severity: "warn", detail: expect.stringContaining("too many folders") });
  });
  it("gateway link problems beat a healthy companion", () => {
    expect(computeOverall(snap({ link: { state: "failed", reason: "r" } }))).toMatchObject({ severity: "error", label: "gateway unavailable" });
    expect(computeOverall(snap({ link: { state: "reconnecting", attempt: 2, reason: "lost" } })).severity).toBe("warn");
    expect(computeOverall(snap({ link: { state: "connecting" } })).severity).toBe("pending");
  });
  it("disconnected workspace is an error", () =>
    expect(computeOverall(snap({ companion: { state: "disconnected", reason: "x" } })).severity).toBe("error"));
});
