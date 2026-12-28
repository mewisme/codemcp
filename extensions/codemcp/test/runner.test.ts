// Real child processes: exit codes, timeouts, cancellation and output limits are what is being proven.
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { descendantsOf, terminateTree, type Termination } from "../src/workspace/proctree.js";
import { commandShell, runCommand } from "../src/workspace/runner.js";

const node = (code: string): string => `"${process.execPath}" -e "${code.replace(/"/g, '\\"')}"`;
const base = { cwd: tmpdir(), timeoutMs: 20_000, signal: new AbortController().signal };

describe("runCommand", () => {
  it("masks a secret that the program writes in two pieces, in the live output and in the result", async () => {
    const seen: string[] = [];
    const prog = "process.stdout.write('start sk-abcdefghijkl'); setTimeout(() => process.stdout.write('mnopqrstuvwx end\\nnext\\n'), 150)";
    const r = await runCommand({ ...base, command: node(prog), onData: (c) => seen.push(c) });
    const live = seen.join("");
    expect(live).not.toContain("abcdefghijkl");
    expect(live).not.toContain("mnopqrstuvwx");
    expect(live).toContain("start ***");
    expect(live).toContain("next");
    expect(r.output).not.toContain("mnopqrstuvwx");
  });

  it("reports the real exit code and captured output", async () => {
    const ok = await runCommand({ ...base, command: node("console.log('out'); console.error('err')") });
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false, truncated: false });
    expect(ok.output).toContain("out");
    expect(ok.output).toContain("err");
    const bad = await runCommand({ ...base, command: node("process.exit(7)") });
    expect(bad.exitCode).toBe(7);
  });

  it.skipIf(commandShell().family !== "cmd")("refuses several lines for cmd.exe, which would run only the first", async () => {
    await expect(runCommand({ ...base, command: "echo one\necho two" })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect((await runCommand({ ...base, command: "echo one\r\n" })).output.trim()).toBe("one");
  });

  it("times out, kills the whole process tree and says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-tree-"));
    const marker = join(dir, "beat");
    try {
      writeFileSync(join(dir, "grandchild.js"), `setInterval(() => require("fs").appendFileSync(${JSON.stringify(marker)}, "x"), 50);`);
      writeFileSync(join(dir, "child.js"), `require("child_process").spawn(process.execPath, [${JSON.stringify(join(dir, "grandchild.js"))}], { stdio: "ignore" }); setInterval(() => {}, 1000);`);
      const beats = (): number => (existsSync(marker) ? statSync(marker).size : 0);
      const run = runCommand({ ...base, timeoutMs: 5000, command: `"${process.execPath}" "${join(dir, "child.js")}"` });
      const end = Date.now() + 4500;
      while (beats() === 0 && Date.now() < end) await new Promise((res) => setTimeout(res, 25));
      expect(beats(), "the grandchild ran before the kill").toBeGreaterThan(0);
      expect((await run).timedOut).toBe(true);
      await new Promise((res) => setTimeout(res, 600));
      const first = beats();
      await new Promise((res) => setTimeout(res, 400));
      expect(beats(), "grandchild kept running after the tree kill").toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);

  it("cancellation kills the command and rejects as Cancelled (never a success)", async () => {
    const ac = new AbortController();
    const p = runCommand({ ...base, signal: ac.signal, command: node("setInterval(()=>{},1000)") });
    setTimeout(() => ac.abort(), 300);
    await expect(p).rejects.toMatchObject({ code: "Cancelled" });
    await expect(runCommand({ ...base, signal: ac.signal, command: node("1") })).rejects.toMatchObject({ code: "Cancelled" });
  });

  it("bounds a flood of output, keeping head and tail", async () => {
    const r = await runCommand({ ...base, command: node("for(let i=0;i<40000;i++)console.log('line '+i+' '+'x'.repeat(40)); console.log('THE-END')") });
    expect(r.truncated).toBe(true);
    expect(r.totalBytes).toBeGreaterThan(1_500_000);
    expect(r.output.length).toBeLessThan(300 * 1024);
    expect(r.output).toContain("line 0 ");
    expect(r.output).toContain("THE-END");
    expect(r.output).toContain("bytes omitted");
  }, 30_000);

  it("never hands credentials to the command and masks secrets in output", async () => {
    const env = { ...process.env, OPENAI_API_KEY: "sk-live-1234567890abcdef", MY_SECRET_VALUE: "supersecretvalue99" } as NodeJS.ProcessEnv;
    const r = await runCommand({ ...base, env, command: node("console.log('key=' + (process.env.OPENAI_API_KEY ?? 'unset')); console.log('printed sk-abcdefghijklmnopqrstuv')") });
    expect(r.output).toContain("key=unset");
    expect(r.output).not.toContain("sk-abcdefghijklmnopqrstuv");
  });

  it("does not pass variables loaded from another project's .env file", async () => {
    // Variables a tool such as dotenv put into the extension host for project A must not reach a command run for project B.
    const foreign = { DATABASE_URL: "postgres://a/db", NEXT_PUBLIC_API: "https://a.example", PROJECT_A_FLAG: "1", NODE_OPTIONS: "--inspect" };
    const env = { ...process.env, ...foreign } as NodeJS.ProcessEnv;
    const names = Object.keys(foreign).map((k) => JSON.stringify(k)).join(",");
    const r = await runCommand({ ...base, env, command: node(`console.log('seen=' + [${names.replace(/"/g, "'")}].filter((k) => k in process.env).join(','))`) });
    expect(r.output).toContain("seen=");
    expect(r.output).not.toMatch(/seen=\S/);
  });

  it("streams masked chunks to the terminal as they arrive", async () => {
    const chunks: string[] = [];
    await runCommand({ ...base, command: node("console.log('Bearer abcdefghijklmnopqrstuvwxyz'); console.log('done')"), onData: (c) => chunks.push(c) });
    const all = chunks.join("");
    expect(all).toContain("done");
    expect(all).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
});

describe("process-tree termination is proven, not assumed", () => {
  // Three levels below the shell: shell -> node -> node -> node, each writing its pid, plus an unrelated bystander.
  const spawnTree = (dir: string): string => {
    const script = join(dir, "tree.js");
    writeFileSync(script, "const fs=require('fs');fs.appendFileSync(process.argv[2],process.pid+'\\n');const n=Number(process.argv[3]);if(n>0)require('child_process').spawn(process.execPath,[process.argv[1],process.argv[2],String(n-1)],{stdio:'ignore'});setInterval(()=>{},1000);");
    return `"${process.execPath}" "${script}" "${join(dir, "pids.txt")}" 2`;
  };
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const waitFor = async (f: () => boolean, ms = 10_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  };

  it("cancelling a multi-level tree reports it gone, every member is dead, and an unrelated process is untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-tree-"));
    const bystander = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    try {
      const ac = new AbortController();
      const seen: Termination[] = [];
      const p = runCommand({ ...base, signal: ac.signal, command: spawnTree(dir), onTermination: (t) => seen.push(t) });
      const pidFile = join(dir, "pids.txt");
      await waitFor(() => existsSync(pidFile) && new Set(readFileSync(pidFile, "utf8").split("\n").filter(Boolean)).size >= 3);
      const pids = [...new Set(readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number))];
      expect(pids.length, "three levels started").toBeGreaterThanOrEqual(3);
      ac.abort();
      await expect(p).rejects.toMatchObject({ code: "Cancelled" });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ outcome: "gone", survivors: 0 });
      for (const pid of pids) expect(isAlive(pid), `pid ${pid} of the tree is gone`).toBe(false);
      expect(isAlive(bystander.pid!), "a process CodeMCP did not start is never killed").toBe(true);
    } finally {
      bystander.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("a timeout reports the outcome on the result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-tree-"));
    try {
      const r = await runCommand({ ...base, timeoutMs: 1500, command: spawnTree(dir) });
      expect(r.timedOut).toBe(true);
      expect(r.termination).toMatchObject({ outcome: "gone" });
      const pids = readFileSync(join(dir, "pids.txt"), "utf8").split("\n").filter(Boolean).map(Number);
      for (const pid of pids) expect(isAlive(pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("stops many trees at once and still proves every one of them gone", async () => {
    const kids = Array.from({ length: 16 }, () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" }));
    try {
      await new Promise((r) => setTimeout(r, 1000));
      const results = await Promise.all(kids.map((k) => terminateTree(k.pid!, 30_000)));
      expect(results.map((r) => r.outcome)).toEqual(kids.map(() => "gone"));
      for (const k of kids) expect(isAlive(k.pid!)).toBe(false);
    } finally {
      for (const k of kids) if (k.pid !== undefined && isAlive(k.pid)) k.kill("SIGKILL");
    }
  }, 60_000);
});

describe("descendantsOf", () => {
  it("follows parents, ignores older lookalikes and reused pids", () => {
    const procs = [
      { pid: 10, ppid: 1, start: 100 },
      { pid: 11, ppid: 10, start: 110 },
      { pid: 12, ppid: 11, start: 120 },
      { pid: 13, ppid: 10, start: 50 }, // claims parent 10 but is older than it: a reused parent pid, not a child
      { pid: 20, ppid: 1, start: 130 },
    ];
    expect([...descendantsOf(10, procs).keys()].sort()).toEqual([10, 11, 12]);
    // a known member whose pid was reused by another process is not matched
    expect(descendantsOf(10, [{ pid: 11, ppid: 1, start: 999 }, { pid: 10, ppid: 1, start: 100 }], new Map([[10, 100], [11, 110]])).get(11)).toBe(110);
  });
});
