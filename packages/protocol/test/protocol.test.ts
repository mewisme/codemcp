import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MAX_FRAME_BYTES, PROTOCOL_VERSION, ProtocolError, checkCompatibility, encodeEnvelope, errorResponse,
  makeRequest, okResponse, parseEnvelope, sanitizeDiagnostic, setDiagnosticFolders, unwrapResponse,
} from "../src/index.js";

interface Case { name: string; raw: string; expect: string }
const cases = JSON.parse(readFileSync(new URL("../fixtures/cases.json", import.meta.url), "utf8")) as Case[];

function classify(raw: string): string {
  try {
    parseEnvelope(raw);
    return "ok";
  } catch (e) {
    if (e instanceof ProtocolError) return e.code;
    throw e;
  }
}

describe("shared fixtures (identical to crates/protocol)", () => {
  it("has a meaningful number of cases", () => expect(cases.length).toBeGreaterThanOrEqual(20));
  for (const c of cases) it(c.name, () => expect(classify(c.raw)).toBe(c.expect));
});

describe("bounds", () => {
  it("rejects oversize frames before parsing", () => {
    expect(classify("{".repeat(MAX_FRAME_BYTES + 1))).toBe("PayloadTooLarge");
    expect(classify("\u20ac".repeat(MAX_FRAME_BYTES / 3 + 1))).toBe("PayloadTooLarge"); // multi-byte counts as bytes
  });
  it("does not crash on pathologically deep nesting", () => {
    const deep = `{"v":1,"kind":"request","id":"a","method":"m","payload":${"[".repeat(200_000)}1${"]".repeat(200_000)}}`;
    expect(classify(deep)).toBe("InvalidRequest");
  });
  it("refuses to encode a payload nested deeper than the other side parses", () => {
    const nested = (levels: number): Record<string, unknown> => { let v: Record<string, unknown> = {}; for (let i = 1; i < levels; i++) v = { a: v }; return v; };
    expect(classify(encodeEnvelope(makeRequest("a", "m", nested(126))))).toBe("ok");
    expect(() => encodeEnvelope(makeRequest("a", "m", nested(127)))).toThrowError(expect.objectContaining({ code: "PayloadTooLarge" }));
  });
  it("refuses to encode an oversize envelope", () => {
    const big = makeRequest("a", "m", { blob: "x".repeat(MAX_FRAME_BYTES) });
    expect(() => encodeEnvelope(big)).toThrowError(expect.objectContaining({ code: "PayloadTooLarge" }));
  });
  it("rejects invalid UTF-8 bytes", () => {
    expect(() => parseEnvelope(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))).toThrow(TypeError);
  });
});

describe("round trip and correlation", () => {
  it("round-trips a request/response pair", () => {
    const req = makeRequest("r1", "ping", { a: 1 }, { windowInstanceId: "w1", deadlineUnixMs: 1_700_000_000_000 });
    const parsed = parseEnvelope(encodeEnvelope(req));
    expect(parsed).toEqual(req);
    const res = parseEnvelope(encodeEnvelope(okResponse(parsed, "r2", { pong: true })));
    expect(unwrapResponse(res, "r1")).toEqual({ pong: true });
    expect(res.windowInstanceId).toBe("w1");
  });
  it("encodes text that was cut inside a character as JSON every parser accepts", () => {
    const req = makeRequest("r1", "m", { cut: "ab\ud83d", tail: "\ude00c", whole: "\u{1f600}", literal: "C:\\ud83d\\", "key\ud83d": 1 });
    const frame = encodeEnvelope(req);
    expect(frame).toContain('{"cut":"ab\ufffd","tail":"\ufffdc","whole":"\u{1f600}","literal":"C:\\\\ud83d\\\\","key\ufffd":1}');
    expect(parseEnvelope(frame).payload).toEqual({ cut: "ab\ufffd", tail: "\ufffdc", whole: "\u{1f600}", literal: "C:\\ud83d\\", "key\ufffd": 1 });
  });
  it("unwrap throws the carried typed error and rejects wrong correlation", () => {
    const err = errorResponse(makeRequest("r1", "x"), "e1", { code: "NotActive", message: "none active" });
    expect(() => unwrapResponse(err, "r1")).toThrowError(expect.objectContaining({ code: "NotActive" }));
    expect(() => unwrapResponse(err, "other")).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
  });
  it("never produces prototype pollution from hostile payloads", () => {
    expect(classify('{"v":1,"kind":"request","id":"a","method":"m","payload":{"__proto__":{"polluted":true}}}')).toBe("InvalidRequest");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("compatibility enforcement", () => {
  const local = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
  it("accepts identical builds", () => expect(checkCompatibility(local, { ...local })).toBeUndefined());
  it("rejects component version skew", () =>
    expect(checkCompatibility(local, { ...local, componentVersion: "0.2.0" })?.code).toBe("ProtocolMismatch"));
  it("rejects protocol skew", () =>
    expect(checkCompatibility(local, { ...local, protocolVersion: 2 })?.code).toBe("ProtocolMismatch"));
});

describe("diagnostic sanitising", () => {
  it("removes absolute paths (Windows and POSIX)", () => {
    const s = sanitizeDiagnostic("\\\\?\\C:\\Users\\someone\\AppData\\Local\\Temp\\x.node is not a valid Win32 application; /home/someone/.cache/x.so: file too short");
    expect(s).not.toMatch(/someone|AppData|home/);
    expect(s).toContain("<path>");
  });
  it("removes a file in the root of a drive, and leaves URLs and ratios alone", () => {
    expect(sanitizeDiagnostic("C:\\secret.txt x")).toBe("<path> x");
    expect(sanitizeDiagnostic("cannot open 'd:/secret.txt'")).toBe("cannot open '<path>'");
    expect(sanitizeDiagnostic("GET http://localhost: 1:/2")).toBe("GET http://localhost: 1:/2");
  });
  it("removes paths below a known folder whose name holds spaces, in either slash style and letter case", () => {
    setDiagnosticFolders(["C:\\Users\\John Smith", "/home/ann lee/", "/root", "C:\\", "/"]);
    try {
      expect(sanitizeDiagnostic("cannot open C:\\Users\\John Smith\\proj\\a.txt")).toBe("cannot open <path>");
      expect(sanitizeDiagnostic("spawn c:/users/john smith/x.exe ENOENT")).toBe("spawn <path> ENOENT");
      expect(sanitizeDiagnostic(JSON.stringify({ p: "C:\\Users\\John Smith\\a.txt" }))).toBe('{"p":"<path>"}');
      expect(sanitizeDiagnostic("no such folder: /home/ann lee")).toBe("no such folder: <path>");
      expect(sanitizeDiagnostic("cannot read /root: denied")).toBe("cannot read <path>: denied");
      expect(sanitizeDiagnostic("no root of a / b in C: in src/root")).toBe("no root of a / b in C: in src/root");
    } finally {
      setDiagnosticFolders([]);
    }
  });
});

import { parseExecution } from "../src/index.js";

interface ExecCase { name: string; raw: string; expect: string }
const execCases = JSON.parse(readFileSync(new URL("../fixtures/execution-cases.json", import.meta.url), "utf8")) as ExecCase[];

describe("execution envelope fixtures (identical to crates/protocol)", () => {
  for (const c of execCases) {
    it(c.name, () => {
      let got = "ok";
      try {
        parseExecution(JSON.parse(c.raw));
      } catch (e) {
        if (e instanceof ProtocolError) got = e.code;
        else throw e;
      }
      expect(got).toBe(c.expect);
    });
  }
});

describe("bridge proof", () => {
  it("round-trips and is validated like the Rust codec", () => {
    const frame = encodeEnvelope(makeRequest("a", "hello", {}, { proof: "0123456789abcdef0123456789abcdef" }));
    expect(parseEnvelope(frame).proof).toBe("0123456789abcdef0123456789abcdef");
    for (const bad of ["has space", "x".repeat(300), 7]) {
      const raw = JSON.stringify({ v: 1, kind: "request", id: "a", method: "hello", proof: bad, payload: {} });
      expect(() => parseEnvelope(raw), String(bad).slice(0, 10)).toThrow();
    }
  });
});
