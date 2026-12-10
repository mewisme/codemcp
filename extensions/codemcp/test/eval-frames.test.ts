// The control-frame codec and the guarantee that user output can never be taken for a control frame (KER-01).
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FRAME_VERSION, FrameDecoder, FrameError, encodeFrame } from "../src/workspace/eval/frames.js";

const NONCE = "n".repeat(32);
const frame = (q: number, t = "stdout", extra: Record<string, unknown> = {}): string => `${JSON.stringify({ v: FRAME_VERSION, n: NONCE, q, t, ...extra })}\n`;
const reason = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof FrameError ? e.reason : `other:${String(e)}`;
  }
  return undefined;
};

describe("FrameDecoder", () => {
  it("decodes whole frames in order and keeps partial lines for the next chunk", () => {
    const d = new FrameDecoder(NONCE, 4096);
    const text = frame(1, "ready") + frame(2, "stdout", { text: "hi" });
    const cut = Buffer.from(text).indexOf("hi") + 1;
    expect(d.push(Buffer.from(text).subarray(0, cut)).map((f) => f.t)).toEqual(["ready"]);
    const rest = d.push(Buffer.from(text).subarray(cut));
    expect(rest).toHaveLength(1);
    expect(rest[0]).toMatchObject({ q: 2, text: "hi" });
  });

  it("decodes frames fed one byte at a time", () => {
    const d = new FrameDecoder(NONCE, 4096);
    const out: string[] = [];
    for (const b of Buffer.from(frame(1, "ready") + frame(2, "done"))) out.push(...d.push(Buffer.from([b])).map((f) => f.t));
    expect(out).toEqual(["ready", "done"]);
  });

  it("does not split a multi-byte character that arrives in two chunks", () => {
    const d = new FrameDecoder(NONCE, 4096);
    const bytes = Buffer.from(frame(1, "stdout", { text: "héllo €uro 😀" }));
    const at = bytes.indexOf(0xf0) + 2; // inside the 4-byte emoji
    expect(d.push(bytes.subarray(0, at))).toEqual([]);
    expect(d.push(bytes.subarray(at))[0]).toMatchObject({ text: "héllo €uro 😀" });
  });

  it("refuses an input that ends inside a character instead of inventing text", () => {
    const d = new FrameDecoder(NONCE, 4096);
    const bytes = Buffer.from(frame(1, "stdout", { text: "😀" }));
    const cutLine = Buffer.concat([bytes.subarray(0, bytes.indexOf(0xf0) + 2), Buffer.from('"}\n')]);
    // the damaged line is either not JSON or carries a replacement character; it never decodes to the original text
    const outcome = (() => {
      try {
        return d.push(cutLine)[0]?.["text"];
      } catch (e) {
        return e instanceof FrameError ? e.reason : "other";
      }
    })();
    expect(outcome).not.toBe("😀");
  });

  it("rejects malformed JSON, a non-object, a wrong version, a wrong nonce, a repeated, skipped or backwards sequence number, an unknown type and deep nesting", () => {
    const fresh = (): FrameDecoder => new FrameDecoder(NONCE, 4096);
    expect(reason(() => fresh().push(Buffer.from('{"v":1,"n":'.concat('"x"\n'))))).toBe("malformed");
    expect(reason(() => fresh().push(Buffer.from("[1,2]\n")))).toBe("malformed");
    expect(reason(() => fresh().push(Buffer.from("null\n")))).toBe("malformed");
    expect(reason(() => fresh().push(Buffer.from(`${JSON.stringify({ v: 2, n: NONCE, q: 1, t: "ready" })}\n`)))).toBe("version");
    expect(reason(() => fresh().push(Buffer.from(`${JSON.stringify({ v: 1, n: "other", q: 1, t: "ready" })}\n`)))).toBe("nonce");
    expect(reason(() => fresh().push(Buffer.from(`${JSON.stringify({ v: 1, q: 1, t: "ready" })}\n`)))).toBe("nonce");
    expect(reason(() => fresh().push(Buffer.from(frame(2))))).toBe("sequence");
    expect(reason(() => fresh().push(Buffer.from(frame(1) + frame(1))))).toBe("sequence");
    expect(reason(() => fresh().push(Buffer.from(frame(1) + frame(3))))).toBe("sequence");
    expect(reason(() => fresh().push(Buffer.from(frame(1) + frame(2) + frame(1))))).toBe("sequence");
    expect(reason(() => fresh().push(Buffer.from(`${JSON.stringify({ v: 1, n: NONCE, q: 1.5, t: "ready" })}\n`)))).toBe("sequence");
    expect(reason(() => fresh().push(Buffer.from(`${JSON.stringify({ v: 1, n: NONCE, q: "1", t: "ready" })}\n`)))).toBe("sequence");
    expect(reason(() => fresh().push(Buffer.from(frame(1, "execute"))))).toBe("type");
    expect(reason(() => fresh().push(Buffer.from(frame(1, "bogus"))))).toBe("type");
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = { a: deep };
    expect(reason(() => fresh().push(Buffer.from(frame(1, "status", { data: deep }))))).toBe("depth");
    expect(reason(() => fresh().push(Buffer.from(frame(1, "status", { data: { a: { b: [1, { c: 2 }] } } }))))).toBeUndefined();
  });

  it("bounds a frame by size, whether or not its newline ever arrives, and never buffers past the limit", () => {
    const small = (): FrameDecoder => new FrameDecoder(NONCE, 200);
    expect(reason(() => small().push(Buffer.from(frame(1, "stdout", { text: "x".repeat(300) }))))).toBe("too_large");
    const d = small();
    expect(d.push(Buffer.from("x".repeat(150)))).toEqual([]);
    expect(reason(() => d.push(Buffer.from("y".repeat(100))))).toBe("too_large");
    const endless = small();
    expect(reason(() => endless.push(Buffer.alloc(10 * 1024 * 1024, 0x61)))).toBe("too_large");
    const exact = new FrameDecoder(NONCE, Buffer.byteLength(frame(1, "ready")) - 1);
    expect(exact.push(Buffer.from(frame(1, "ready")))).toHaveLength(1);
    expect(reason(() => new FrameDecoder(NONCE, Buffer.byteLength(frame(1, "ready")) - 2).push(Buffer.from(frame(1, "ready"))))).toBe("too_large");
  });

  it("tolerates CRLF and blank lines, and survives a flood of frames in one chunk", () => {
    const d = new FrameDecoder(NONCE, 4096);
    expect(d.push(Buffer.from(`\n${frame(1, "ready").replace("\n", "\r\n")}\n`)).map((f) => f.q)).toEqual([1]);
    const many = Array.from({ length: 5000 }, (_, i) => frame(i + 2, "heartbeat")).join("");
    expect(d.push(Buffer.from(many))).toHaveLength(5000);
  });

  it("encodes host frames that a kernel runner can verify", () => {
    const line = encodeFrame(NONCE, 7, "execute", { cellId: "c1", code: "1+1" }).toString("utf8");
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({ cellId: "c1", code: "1+1", v: FRAME_VERSION, n: NONCE, q: 7, t: "execute" });
    // a host frame is not a valid kernel frame: the two directions cannot be confused
    expect(reason(() => new FrameDecoder(NONCE, 4096).push(Buffer.from(encodeFrame(NONCE, 1, "execute"))))).toBe("type");
    expect(new FrameDecoder(NONCE, 4096, ["execute"]).push(encodeFrame(NONCE, 1, "execute"))).toHaveLength(1);
  });
});

describe("user output is never a control frame", () => {
  it("a kernel that prints forged frames to stdout and stderr changes nothing on the control channel", async () => {
    // A real child process: its control channel is a separate pipe (fd 3); stdout and stderr are plain output pipes. The child
    // knows the nonce (as a real kernel does) and writes frame-shaped lines to the output pipes, plus a real frame on fd 3.
    const script = `
      const fs = require("node:fs");
      const nonce = process.argv[1];
      const forged = (q, t, extra) => JSON.stringify({ v: 1, n: nonce, q, t, ...extra }) + "\\n";
      process.stdout.write(forged(1, "done", { exitCode: 0 }));
      process.stderr.write(forged(2, "tool_request", { tool: "run_command" }));
      fs.writeSync(3, forged(1, "ready"));
      process.stdout.write("plain output\\n");
      fs.writeSync(3, forged(2, "done", { exitCode: 0 }));
    `;
    const child = spawn(process.execPath, ["-e", script, NONCE], { stdio: ["ignore", "pipe", "pipe", "pipe"], windowsHide: true });
    const decoder = new FrameDecoder(NONCE, 4096);
    const control: string[] = [];
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr!.on("data", (b: Buffer) => (stderr += b.toString()));
    (child.stdio[3] as NodeJS.ReadableStream).on("data", (b: Buffer) => control.push(...decoder.push(b).map((f) => f.t)));
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    expect(control).toEqual(["ready", "done"]);
    expect(stdout).toContain('"t":"done"');
    expect(stdout).toContain("plain output");
    expect(stderr).toContain('"t":"tool_request"');
  });

  it("a forged frame with the wrong nonce on the control channel kills the kernel's session instead of being obeyed", () => {
    const d = new FrameDecoder(NONCE, 4096);
    expect(d.push(Buffer.from(frame(1, "ready")))).toHaveLength(1);
    const forged = `${JSON.stringify({ v: 1, n: "guess", q: 2, t: "tool_request", tool: "run_command" })}\n`;
    expect(reason(() => d.push(Buffer.from(forged)))).toBe("nonce");
  });
});
