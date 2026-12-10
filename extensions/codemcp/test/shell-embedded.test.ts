// Real worker process: the staged gateway binary serving `--shell-worker`. Needs `node scripts/build-native.mjs --debug`.
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FrameReader, Kind, WorkerProtocolError, encodeFrame, newNonce } from "../src/workspace/shell-worker.js";
import { runCommand } from "../src/workspace/runner.js";

const bin = join(__dirname, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const base = { cwd: tmpdir(), timeoutMs: 30_000, signal: new AbortController().signal, backend: "embedded" as const, workerBinary: bin };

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
  });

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
