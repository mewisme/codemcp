import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminateTree } from "../src/workspace/proctree.js";

// A descendant that started its own process group (like the embedded shell's externals) is outside the group signal.
describe.skipIf(process.platform === "win32")("terminateTree on POSIX", () => {
  it("also stops descendants that left the process group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-ptree-"));
    const file = join(dir, "gpid");
    const grand = "setInterval(()=>{},1000)";
    const parent = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grand)}],{detached:true,stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(file)},String(c.pid));setInterval(()=>{},1000)`;
    const child = spawn(process.execPath, ["-e", parent], { stdio: "ignore", detached: true });
    try {
      for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50)); // real processes: wait for the pid file
      const gpid = Number(readFileSync(file, "utf8"));
      expect(() => process.kill(gpid, 0)).not.toThrow();
      const t = await terminateTree(child.pid as number);
      expect(t.outcome).toBe("gone");
      expect(() => process.kill(gpid, 0)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts a process that ended but that its parent never reaped as gone", async () => {
    // The shell becomes a program that does not know about the child it inherited.
    const child = spawn("sh", ["-c", "sleep 60 & echo $!; exec sleep 61"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const pid = Number(await new Promise<string>((r) => child.stdout.once("data", (b: Buffer) => r(b.toString()))));
      const began = Date.now();
      expect(await terminateTree(pid)).toMatchObject({ outcome: "gone" });
      expect(Date.now() - began).toBeLessThan(5000);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
