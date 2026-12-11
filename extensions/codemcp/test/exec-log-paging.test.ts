import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FRAME_BYTES, encodeEnvelope, makeRequest, okResponse } from "@codemcp/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecLogStore, LogOffsetError, LogStaleError, PAGE_MAX_BYTES, type LogOpenOptions } from "../src/workspace/exec-log.js";
import { readLog } from "./support/exec-log-read.js";

const roots: string[] = [];
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "cm-paging-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});
const o = (): LogOpenOptions => ({ source: "command", title: "t", operationId: "op-1", generation: 1, workspace: "ws-a" });
const body = (text: string): string[] => text.split("\n").filter((l) => !l.startsWith("# ") && l !== "");
const big = { maxLogBytes: 32 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024, maxPendingBytes: 128 * 1024 * 1024 };

/** Unicode that has 1, 2, 3 and 4 byte characters on every line. */
const line = (i: number): string => `line ${i} héllo 世界 😀 ${"é".repeat(i % 7)}`;
function unicodeLog(s: ExecLogStore, bytes: number): { id: string; expected: string[] } {
  const h = s.open(o());
  const expected: string[] = [];
  let n = 0;
  for (let i = 0; n < bytes; i++) {
    const l = line(i);
    expected.push(`out | ${l}`);
    h.write("out", `${l}\n`);
    n += Buffer.byteLength(l) + 7;
  }
  h.end("exit code 0");
  return { id: h.id, expected };
}

describe("reading a log in pages", () => {
  it.each([2, 8])("opens a %i MiB log of Unicode text in bounded pages that fit a protocol frame and add up exactly", async (mib) => {
    const s = new ExecLogStore(root(), big);
    const { id, expected } = unicodeLog(s, mib * 1024 * 1024);
    let offset = 0;
    let epoch: number | undefined;
    let pages = 0;
    const parts: string[] = [];
    for (;;) {
      const page = (await s.readPage(id, { offset, ...(epoch !== undefined ? { epoch } : {}) }))!;
      const text = Buffer.byteLength(page.text);
      expect(page.offset).toBe(offset);
      expect(page.next - page.offset).toBe(text); // the offsets are bytes and the page ends on a whole character
      expect(text).toBeLessThanOrEqual(PAGE_MAX_BYTES);
      expect(page.text).not.toContain("\uFFFD");
      const frame = encodeEnvelope(okResponse(makeRequest("req-1", "inspect.logRead"), "res-1", { id, info: page.info, epoch: page.epoch, offset: page.offset, next: page.next, size: page.size, eof: page.eof, text: page.text }));
      expect(Buffer.byteLength(frame)).toBeLessThan(MAX_FRAME_BYTES / 2);
      parts.push(page.text);
      pages++;
      epoch = page.epoch;
      offset = page.next;
      if (page.eof) {
        expect(page.next).toBe(page.size);
        break;
      }
    }
    expect(pages).toBeGreaterThan(Math.floor((mib * 1024 * 1024) / PAGE_MAX_BYTES));
    expect(body(parts.join(""))).toEqual(expected);
  }, 60_000);

  it("cuts pages only between characters, whatever the page size", async () => {
    const s = new ExecLogStore(root(), big);
    const h = s.open(o());
    h.write("out", `${"😀".repeat(5000)}\n${"世".repeat(5000)}\n`);
    h.end("exit code 0");
    for (const size of [4096, 4097, 4098, 4099, 5000]) {
      const r = (await readLog(s, h.id, size))!;
      expect(r.text).toContain("😀".repeat(5000));
      expect(r.text).toContain("世".repeat(5000));
      expect(r.text).not.toContain("\uFFFD");
    }
  });

  it("marks eof only on the last page and picks up what was appended since, within the same epoch", async () => {
    const s = new ExecLogStore(root());
    const h = s.open(o());
    h.write("out", "first\n");
    const a = (await s.readPage(h.id))!;
    expect(a.eof).toBe(true);
    h.write("out", "second\n");
    const b = (await s.readPage(h.id, { offset: a.next, epoch: a.epoch }))!;
    expect(b.epoch).toBe(a.epoch);
    expect(b.text).toBe("out | second\n");
    expect(b.eof).toBe(true);
    const empty = (await s.readPage(h.id, { offset: b.next, epoch: b.epoch }))!;
    expect(empty).toMatchObject({ text: "", eof: true, next: b.next });
  });

  it("refuses a stale epoch after a clear, an offset past the end and an offset inside a character", async () => {
    const s = new ExecLogStore(root());
    const h = s.open(o());
    h.write("out", "é\n");
    const a = (await s.readPage(h.id))!;
    const mid = Buffer.byteLength(a.text.slice(0, a.text.indexOf("é"))) + 1;
    await expect(s.readPage(h.id, { offset: mid, epoch: a.epoch })).rejects.toBeInstanceOf(LogOffsetError);
    await expect(s.readPage(h.id, { offset: a.size + 10, epoch: a.epoch })).rejects.toBeInstanceOf(LogStaleError);
    await s.clear("all");
    await expect(s.readPage(h.id, { offset: a.next, epoch: a.epoch })).rejects.toBeInstanceOf(LogStaleError);
    const fresh = (await s.readPage(h.id))!;
    expect(fresh.epoch).not.toBe(a.epoch);
    expect(fresh.text).toContain("cleared");
  });
});

describe("bounds", () => {
  it("writes a stream with no newline as bounded lines without losing a character", async () => {
    const s = new ExecLogStore(root(), big);
    const h = s.open(o());
    const chunk = "x".repeat(100 * 1024);
    for (let i = 0; i < 10; i++) h.write("out", chunk);
    h.end("exit code 0");
    const lines = body((await readLog(s, h.id))!.text);
    expect(lines.length).toBeGreaterThan(10);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(64 * 1024 + "out | ".length);
    expect(lines.map((l) => l.slice(6)).join("")).toBe(chunk.repeat(10));
  });

  it("keeps a 100 MiB stream with no newline within the bounds on what it holds", async () => {
    const s = new ExecLogStore(root(), { maxPendingBytes: 256 * 1024 });
    const h = s.open(o());
    const chunk = "y".repeat(64 * 1024);
    for (let i = 0; i < 1600; i++) h.write("out", chunk);
    // nothing reached the disk yet (no await above): what is accepted is bounded by the pending limit, the rest is counted as dropped
    const info = s.list()[0]!;
    expect(info.bytes).toBeLessThan(256 * 1024 + 4096);
    expect(info.droppedBytes).toBeGreaterThan(90 * 1024 * 1024);
    h.end("exit code 0");
    const r = (await readLog(s, h.id))!;
    expect(Buffer.byteLength(r.text)).toBeLessThan(256 * 1024 + 4096);
    expect(r.text).toContain("not stored");
    expect(r.info.capped).toBe(true);
  });

  it("stores at most the per-log limit of a long stream and drops the rest", async () => {
    const s = new ExecLogStore(root(), { maxLogBytes: 1024 * 1024, maxPendingBytes: 64 * 1024 * 1024 });
    const h = s.open(o());
    const chunk = "z".repeat(64 * 1024);
    for (let i = 0; i < 200; i++) h.write("out", chunk);
    h.end("exit code 0");
    const r = (await readLog(s, h.id))!;
    expect(Buffer.byteLength(r.text)).toBeLessThan(1024 * 1024 + 4096);
    expect(r.text).toContain("log limit reached");
  });
});

describe("clearing a running log", () => {
  it("never lets output from before the clear reappear: queued writes, half lines and the idle flush are all dropped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = new ExecLogStore(root(), { idleFlushMs: 10 });
    const h = s.open(o());
    h.write("out", "queued-before\n");
    h.write("err", "half-before");
    await s.clear("all");
    vi.advanceTimersByTime(50); // the idle flush of the pre-clear half line
    h.write("out", "after\n");
    h.write("err", "half-after");
    h.end("exit code 0");
    const text = (await readLog(s, h.id))!.text;
    expect(text).not.toContain("before");
    expect(body(text)).toEqual(["out | after", "err | half-after"]);
    expect(text).toContain("cleared");
  });

  it("starts a new epoch for every clear", async () => {
    const s = new ExecLogStore(root());
    const h = s.open(o());
    const e0 = (await s.readPage(h.id))!.epoch;
    await s.clear("all");
    const e1 = (await s.readPage(h.id))!.epoch;
    await s.clear("all");
    const e2 = (await s.readPage(h.id))!.epoch;
    expect(new Set([e0, e1, e2]).size).toBe(3);
  });
});
