import { describe, expect, it } from "vitest";
import type { HelloResult } from "@codemcp/protocol";
import { computeOverall, toRows, type Snapshot } from "../src/status.js";

const hello = (native: HelloResult["native"]): HelloResult => ({ componentVersion: "0.1.0", protocolVersion: 1, remoteName: null, platform: "win32", arch: "x64", native });
const snap = (over: Partial<Snapshot>): Snapshot => ({
  componentVersion: "0.1.0", protocolVersion: 1, windowInstanceId: "w",
  companion: { state: "connected", hello: hello({ state: "loaded", version: "0.1.0" }) },
  gateway: { state: "ready", pid: 1, version: "0.1.0" }, ...over,
});

describe("computeOverall never reports healthier than reality", () => {
  it("all green is connected", () => expect(computeOverall(snap({}))).toMatchObject({ severity: "ok", label: "connected" }));
  it("missing companion is an error with a clear label", () =>
    expect(computeOverall(snap({ companion: { state: "missing", reason: "x" } }))).toMatchObject({ severity: "error", label: "workspace companion missing" }));
  it("version skew is an error", () =>
    expect(computeOverall(snap({ companion: { state: "incompatible", reason: "x" } })).label).toBe("version mismatch"));
  it("unavailable native module is degraded, not connected", () =>
    expect(computeOverall(snap({ companion: { state: "connected", hello: hello({ state: "unavailable", reason: "r" }) } }))).toMatchObject({ severity: "warn" }));
  it("a failed gateway beats a healthy companion", () =>
    expect(computeOverall(snap({ gateway: { state: "failed", reason: "r" } }))).toMatchObject({ severity: "error", label: "gateway unavailable" }));
  it("connecting and starting are pending", () => {
    expect(computeOverall(snap({ companion: { state: "connecting" } })).severity).toBe("pending");
    expect(computeOverall(snap({ gateway: { state: "starting" } })).severity).toBe("pending");
  });
  it("disconnected workspace is an error", () =>
    expect(computeOverall(snap({ companion: { state: "disconnected", reason: "x" } })).severity).toBe("error"));
  it("rows carry the same severities", () => {
    const rows = toRows(snap({ gateway: { state: "failed", reason: "boom" } }));
    expect(rows.find((r) => r.label === "Gateway")).toMatchObject({ severity: "error" });
    expect(rows[0]).toMatchObject({ label: "Overall", severity: "error" });
  });
});
