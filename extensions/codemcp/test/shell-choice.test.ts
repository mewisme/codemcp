import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { shellBackendOf } from "../src/workspace/exec-tools.js";
import { fallbackShell, powershellArgs, runCommand } from "../src/workspace/runner.js";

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
  it("starts PowerShell without a profile and returns the exit code of the program that failed", () => {
    const args = powershellArgs("npm test # all");
    expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    expect(args).toHaveLength(5);
    expect(args[4]!.split("\n")).toEqual(["npm test # all", expect.stringContaining("exit $LASTEXITCODE")]);
  });
  it.runIf(process.platform === "win32")("keeps the exit code of a program, a failed cmdlet and a success in PowerShell", async () => {
    const run = async (command: string): Promise<number | null> => (await runCommand({ command, cwd: tmpdir(), timeoutMs: 60_000, signal: new AbortController().signal, fallback: true })).exitCode;
    expect(await run('cmd /c "exit 3" # why')).toBe(3);
    expect(await run("Get-Item ./no-such-file-here -ErrorAction SilentlyContinue")).toBe(1);
    expect(await run("cmd /c \"exit 3\"\nWrite-Output 'a \"b\"'")).toBe(0);
    expect(await run("exit 7")).toBe(7);
  }, 120_000);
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
