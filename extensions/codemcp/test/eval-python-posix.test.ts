// The runner on a POSIX system (process groups, pthread_kill interrupts): driven by test/support/eval-python-driver.py.
// On Windows it runs inside WSL Debian when that exists; otherwise it is skipped with the reason.
import { execFileSync, spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RUNNER } from "./support/eval-python.js";

const DRIVER = fileURLToPath(new URL("./support/eval-python-driver.py", import.meta.url));

function wslReady(): boolean {
  try {
    execFileSync("wsl", ["-d", "Debian", "--", "python3", "--version"], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

const mode: "native" | "wsl" | undefined = process.platform !== "win32" ? "native" : wslReady() ? "wsl" : undefined;

describe("python runner on POSIX", () => {
  it.skipIf(mode === undefined)(
    mode === "wsl" ? "passes the driver in WSL Debian" : "passes the driver natively",
    () => {
      let r;
      if (mode === "wsl") {
        const wsl = (p: string): string => execFileSync("wsl", ["-d", "Debian", "--", "wslpath", "-a", p.replace(/\\/g, "/")], { encoding: "utf8" }).trim();
        // Both files are read straight from the Windows drive; the kernel's process groups and pipes live in Linux.
        r = spawnSync("wsl", ["-d", "Debian", "--cd", "/tmp", "--", "python3", wsl(DRIVER), wsl(RUNNER)], { encoding: "utf8", timeout: 170_000 });
      } else {
        r = spawnSync("python3", [DRIVER, RUNNER], { encoding: "utf8", cwd: dirname(RUNNER), timeout: 170_000 });
      }
      expect(r.stdout + r.stderr).not.toMatch(/^FAIL /m);
      expect(r.status).toBe(0);
      expect((r.stdout.match(/^ok /gm) ?? []).length).toBeGreaterThanOrEqual(16);
    },
    180_000,
  );
});
