// What a process left running after it ended itself: only its members listed while it ran still link the two.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { terminateTree, trackRoot, treeMembers, type TreeRoot } from "../src/workspace/proctree.js";

const dirs: string[] = [];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const size = (f: string): number => statSync(f, { throwIfNoEntry: false })?.size ?? 0;

afterEach(() => {
  for (const d of dirs.splice(0)) {
    writeFileSync(join(d, "stop"), "");
    rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

/** A process whose child has ended and left a detached grandchild, which ignores SIGTERM and writes to `beat` while it runs. */
async function tree(): Promise<{ root: TreeRoot; beat: string; endChild: () => void; end: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "codemcp-members-"));
  dirs.push(dir);
  const beat = join(dir, "beat");
  writeFileSync(join(dir, "beat.cjs"), 'const fs = require("fs"), dir = __dirname; process.chdir(require("os").tmpdir()); process.on("SIGTERM", () => {}); const end = Date.now() + 30000; setInterval(() => { if (fs.existsSync(dir + "/stop") || Date.now() > end || !fs.existsSync(dir)) process.exit(0); fs.appendFileSync(dir + "/beat", "."); }, 20);');
  writeFileSync(join(dir, "child.cjs"), 'const fs = require("fs"); require("child_process").spawn(process.execPath, [__dirname + "/beat.cjs"], { detached: true, stdio: "ignore" }).unref(); setInterval(() => { if (fs.existsSync(__dirname + "/leave")) process.exit(0); }, 20);');
  writeFileSync(join(dir, "root.cjs"), 'require("child_process").spawn(process.execPath, [__dirname + "/child.cjs"], { stdio: "ignore" }); setTimeout(() => {}, 30000);');
  const at = Date.now();
  const child = spawn(process.execPath, [join(dir, "root.cjs")], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
  const root = trackRoot(child, at) as TreeRoot;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  while (size(beat) === 0) await sleep(20);
  return { root, beat, endChild: () => writeFileSync(join(dir, "leave"), ""), end: async () => { child.kill("SIGKILL"); await exited; } };
}

async function runs(beat: string): Promise<boolean> {
  const before = size(beat);
  await sleep(400);
  return size(beat) > before;
}

describe("the members of a tree listed while its root ran", () => {
  it("are ended after the root and the parents in between have gone", async () => {
    const t = await tree();
    const seen = await treeMembers(t.root, 20_000);
    expect(seen?.length ?? 0).toBeGreaterThanOrEqual(3);
    t.endChild();
    await sleep(200);
    await t.end();
    expect(await runs(t.beat)).toBe(true);
    expect((await terminateTree(t.root, 20_000, seen)).outcome).toBe("gone");
    expect(await runs(t.beat)).toBe(false);
  }, 90_000);

  it("are left alone when their pids belong to other processes by now", async () => {
    const t = await tree();
    const seen = await treeMembers(t.root, 20_000);
    t.endChild();
    await sleep(200);
    await t.end();
    await terminateTree(t.root, 20_000, seen?.map((m) => ({ pid: m.pid, start: (m.start ?? 0) - 60_000 })));
    expect(await runs(t.beat)).toBe(true);
  }, 90_000);

  it.skipIf(process.platform === "win32")("are not claimed once the root has ended", async () => {
    const t = await tree();
    await t.end();
    expect(await treeMembers(t.root, 20_000)).toBeUndefined();
  }, 90_000);
});
