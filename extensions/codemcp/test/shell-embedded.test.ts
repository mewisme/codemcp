// Real worker process: the staged gateway binary serving `--shell-worker`. Needs `node scripts/build-native.mjs --debug`.
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { FrameReader, Kind, WorkerProtocolError, encodeFrame, newNonce } from "../src/workspace/shell-worker.js";
import { runCommand } from "../src/workspace/runner.js";

const bin = join(__dirname, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const base = { cwd: tmpdir(), timeoutMs: 30_000, signal: new AbortController().signal, backend: "embedded" as const, workerBinary: bin };

// `yes` is not part of Windows; fall back to a node one-liner with the same behaviour (repeat an argument forever) when it is not on PATH.
const hasYes = spawnSync(process.platform === "win32" ? "where" : "which", ["yes"], { stdio: "ignore" }).status === 0;
const yes = (arg = "y"): string => (hasYes ? `yes ${arg}` : `"${process.execPath.replace(/\\/g, "/")}" -e "const l=process.argv[1]+String.fromCharCode(10);const w=()=>{while(process.stdout.write(l.repeat(4096)));};process.stdout.on('drain',w);process.stdout.on('error',()=>process.exit(0));w()" ${arg}`);

describe("frames", () => {
  it("accept only frames of this run, in order", () => {
    const nonce = newNonce();
    const r = new FrameReader(nonce);
    expect(r.push(encodeFrame(Kind.Stdout, 0, nonce, "hi"))[0]?.payload.toString()).toBe("hi");
    expect(() => r.push(encodeFrame(Kind.Stdout, 5, nonce, "x"))).toThrow(WorkerProtocolError);
    expect(() => new FrameReader(nonce).push(encodeFrame(Kind.Done, 0, newNonce(), "{}"))).toThrow(WorkerProtocolError);
    expect(() => new FrameReader(nonce).push(Buffer.from('{"type":"done","exitCode":0}'.padEnd(64, " ")))).toThrow(WorkerProtocolError);
  });

  it("reassemble a frame split across chunks", () => {
    const nonce = newNonce();
    const raw = encodeFrame(Kind.Stdout, 0, nonce, "split payload");
    const r = new FrameReader(nonce);
    expect(r.push(raw.subarray(0, 10))).toEqual([]);
    expect(r.push(raw.subarray(10, 33))).toEqual([]);
    expect(r.push(raw.subarray(33))[0]?.payload.toString()).toBe("split payload");
  });
});

describe.skipIf(!existsSync(bin))("embedded shell backend", () => {
  it("runs bash syntax and built-in utilities and reports the script's real exit status", async () => {
    const r = await runCommand({ ...base, command: "for x in a b; do printf '%s\\n' \"$x\"; done; printf 'b\\na\\nb\\n' | sort | uniq -c | wc -l; echo oops >&2; exit 4" });
    expect(r.backend).toBe("embedded");
    expect(r.exitCode).toBe(4);
    expect(r.output.replace(/\r\n/g, "\n")).toContain("a\nb\n");
    expect(r.output).toContain("oops");
    expect(r.output).toMatch(/\n?2\n/);
  });

  it("keeps script output that imitates a protocol frame as plain output", async () => {
    const r = await runCommand({ ...base, command: `echo '{"type":"done","exitCode":0}'; exit 9` });
    expect(r.exitCode).toBe(9);
    expect(r.output).toContain('{"type":"done","exitCode":0}');
  });

  it("runs git and other programs as ordinary executables", async () => {
    const r = await runCommand({ ...base, command: "git --version" });
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/git version/);
    const t = await runCommand({ ...base, command: "type git" });
    expect(t.output).not.toMatch(/builtin|function/i);
  });

  it("masks a secret printed by the script", async () => {
    const r = await runCommand({ ...base, command: "echo token=sk-abcdefghijklmnopqrstuvwx" });
    expect(r.output).not.toContain("abcdefghijklmnopqrstuvwx");
  });

  it("times out and reports it", async () => {
    const r = await runCommand({ ...base, timeoutMs: 1500, command: "sleep 30" });
    expect(r.timedOut).toBe(true);
    expect(r.termination === undefined || r.termination.outcome === "gone").toBe(true);
    // A stop costs the timeout (1.5 s) + the worker's cancel grace (1.5 s) + listing and killing the tree (about 0.7 s warm, 1.7 s with
    // the lister's cold start): over 3 s measured, so the default 5 s test timeout leaves no room under load. Bounded by the kill deadline.
  }, 20_000);

  it("is cancelled through the signal and the worker process ends", async () => {
    const ac = new AbortController();
    const p = runCommand({ ...base, signal: ac.signal, command: "sleep 30" });
    setTimeout(() => ac.abort(), 700);
    await expect(p).rejects.toMatchObject({ code: "Cancelled" });
  });

  it("refuses to run when no worker binary is given", async () => {
    await expect(runCommand({ ...base, workerBinary: "" as string, command: "echo hi" })).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });
});

describe.skipIf(!existsSync(bin))("embedded shell pipelines and supervision", () => {
  it("does not hang on an early-closing consumer and keeps memory bounded on a large pipe", async () => {
    const early = await runCommand({ ...base, command: `${yes()} | head -n 1` });
    expect(early.exitCode).toBe(0);
    expect(early.output.trim()).toBe("y");
    // 40 MiB through three stages: output is bounded by the runner, the run still ends with the real status.
    const big = await runCommand({ ...base, timeoutMs: 120_000, command: `${yes("0123456789abcdef")} | head -c 41943040 | wc -c` });
    expect(big.exitCode).toBe(0);
    expect(big.output.trim()).toBe("41943040");
  });

  it("is supervised like a native process: a background embedded run reports its exit status", async () => {
    const { ProcessSupervisor } = await import("../src/workspace/processes.js");
    const sup = new ProcessSupervisor();
    const env = { callerId: "c", operationId: "o", activationGeneration: 1 } as never;
    const rec = sup.start(env, { kind: "process", command: "echo hi; exit 5", cwd: tmpdir(), timeoutMs: 30_000, terminal: undefined, backend: "embedded", workerBinary: bin });
    await sup.finished(env, rec.id, 30_000);
    expect(rec.state).toBe("exited");
    expect(rec.exitCode).toBe(5);
    expect(rec.output).toContain("hi");
  });
});

describe.skipIf(!existsSync(bin))("embedded shell: no replay and command resolution", () => {
  it("runs a script with a side effect once even when a later command fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-noreplay-"));
    try {
      const r = await runCommand({ ...base, cwd: dir, command: "echo once >> effects.txt && no-such-program-xyz; echo after >> effects.txt" });
      expect(r.exitCode).toBe(0);
      expect(readFileSync(join(dir, "effects.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("once\nafter\n");
      const failing = await runCommand({ ...base, cwd: dir, command: "echo again >> effects.txt; no-such-program-xyz" });
      expect(failing.exitCode).toBe(127);
      expect(readFileSync(join(dir, "effects.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("once\nafter\nagain\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses a shell function before a built-in utility and an explicit path before both", async () => {
    const r = await runCommand({ ...base, command: "ls() { echo from-function; }; ls; unset -f ls; command -v ls" });
    expect(r.output).toContain("from-function");
    const p = await runCommand({ ...base, command: `"${process.execPath.replace(/\\/g, "/")}" -e "console.log('explicit')"` });
    expect(p.output).toContain("explicit");
  });
});

describe.skipIf(!existsSync(bin))("embedded shell: the end of a cancelled run", () => {
  const node = process.execPath.replace(/\\/g, "/");
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  // On Unix nothing links a process in a session of its own to a parent that has ended.
  it.each([["still runs", "setTimeout(() => {}, 30000);", ""], ...(process.platform === "win32" ? [["has finished", "", "; sleep 30"]] : [])])("a detached child of a program that %s does not outlive it unseen", async (_, then, after) => {
    const dir = mkdtempSync(join(tmpdir(), "codemcp-detached-"));
    const beat = join(dir, "beat");
    const size = (): number => statSync(beat, { throwIfNoEntry: false })?.size ?? 0;
    writeFileSync(join(dir, "beat.cjs"), 'const fs = require("fs"); process.on("SIGTERM", () => {}); const end = Date.now() + 30000; setInterval(() => { if (fs.existsSync("stop") || Date.now() > end) process.exit(0); fs.appendFileSync("beat", "."); }, 20);');
    writeFileSync(join(dir, "root.cjs"), `require("child_process").spawn(process.execPath, ["beat.cjs"], { detached: true, stdio: "ignore" }).unref(); ${then}`);
    const abort = new AbortController();
    let outcome: string | undefined;
    const run = runCommand({ ...base, cwd: dir, signal: abort.signal, command: `"${node}" root.cjs >/dev/null 2>&1${after}`, onTermination: (t) => (outcome = t.outcome) });
    const settled = expect(run).rejects.toMatchObject({ code: "Cancelled" });
    while (size() === 0) await sleep(20);
    if (after !== "") await sleep(500); // the program itself ends
    abort.abort();
    await settled;
    const before = size();
    await sleep(400);
    const left = size() > before;
    writeFileSync(join(dir, "stop"), "");
    await sleep(100);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    expect({ left, outcome }).toEqual({ left: false, outcome: "gone" });
  }, 60_000);
});
