import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { shellBackendOf } from "../src/workspace/exec-tools.js";
import { fallbackShell } from "../src/workspace/runner.js";

const dirs: string[] = [];
const folder = (): string => {
  const d = mkdtempSync(join(tmpdir(), "shell-"));
  dirs.push(d);
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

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
  it.runIf(process.platform === "win32")("orders PowerShell 7 before Windows PowerShell before cmd on Windows", () => {
    const both = folder();
    writeFileSync(join(both, "pwsh.exe"), "");
    writeFileSync(join(both, "powershell.exe"), "");
    expect(fallbackShell({ PATH: both, SystemRoot: join(both, "none") }).name).toBe("pwsh.exe");
    const only5 = folder();
    writeFileSync(join(only5, "powershell.exe"), "");
    expect(fallbackShell({ PATH: only5, SystemRoot: join(only5, "none") }).name).toBe("powershell.exe");
    const none = folder();
    expect(fallbackShell({ PATH: none, SystemRoot: join(none, "none"), ComSpec: "C:\\Windows\\System32\\cmd.exe" }).family).toBe("cmd");
  });
});
