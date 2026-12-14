import { describe, expect, it } from "vitest";
import { shellBackendOf } from "../src/workspace/exec-tools.js";
import { fallbackShell } from "../src/workspace/runner.js";

describe("shell choice", () => {
  it("prefers the bundled engine when absent or auto and the worker exists", () => {
    expect(shellBackendOf({}, true)).toEqual({ backend: "embedded", fallback: false });
    expect(shellBackendOf({ shell: "auto" }, true)).toEqual({ backend: "embedded", fallback: false });
  });
  it("falls back to the platform shells only without a worker", () => {
    expect(shellBackendOf({}, false)).toEqual({ backend: "native", fallback: true });
    expect(shellBackendOf({ shell: "auto" }, false)).toEqual({ backend: "native", fallback: true });
  });
  it("keeps explicit choices exact", () => {
    expect(shellBackendOf({ shell: "native" }, true)).toEqual({ backend: "native", fallback: false });
    expect(shellBackendOf({ shell: "embedded" }, false)).toEqual({ backend: "embedded", fallback: false });
  });
  it.runIf(process.platform === "win32")("orders PowerShell 7 before Windows PowerShell before cmd on Windows", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const both = mkdtempSync(join(tmpdir(), "shell-"));
    writeFileSync(join(both, "pwsh.exe"), "");
    writeFileSync(join(both, "powershell.exe"), "");
    expect(fallbackShell({ PATH: both, SystemRoot: join(both, "none") }).name).toBe("pwsh.exe");
    const only5 = mkdtempSync(join(tmpdir(), "shell-"));
    writeFileSync(join(only5, "powershell.exe"), "");
    expect(fallbackShell({ PATH: only5, SystemRoot: join(only5, "none") }).name).toBe("powershell.exe");
    const none = mkdtempSync(join(tmpdir(), "shell-"));
    expect(fallbackShell({ PATH: none, SystemRoot: join(none, "none"), ComSpec: "C:\\Windows\\System32\\cmd.exe" }).family).toBe("cmd");
  });
});
