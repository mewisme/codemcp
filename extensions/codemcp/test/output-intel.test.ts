import { describe, expect, it } from "vitest";
import { classifyCommand, optimizeOutput, sniffFormat, type OutputRequest } from "../src/workspace/output-intel.js";

const base = (over: Partial<OutputRequest>): OutputRequest => ({ command: "echo", exitCode: 0, text: "", sourceComplete: true, outputMode: "auto", rawMaskedArtifactId: "art-1", ...over });
const cargoOk = (n: number): string => Array.from({ length: n }, (_, i) => `   Compiling crate-${i} v0.1.${i} (C:\\work\\crate-${i})`).join("\n") + "\n    Finished `dev` profile [unoptimized] target(s) in 3.21s\n";

describe("classifyCommand", () => {
  it("accepts a simple command and strips env assignments and exe suffixes", () => {
    expect(classifyCommand("CI=1 C:\\bin\\cargo.exe test -p x")).toEqual({ kind: "simple", program: "cargo", args: ["test", "-p", "x"] });
  });
  it.each([
    ["cargo test | tee out.txt", "piped"],
    ["cargo test && cargo build", "compound"],
    ["cargo test > out.txt", "compound"],
    ["echo $(date)", "compound"],
    ["cargo test; echo done", "compound"],
    ["echo 'unterminated", "compound"],
  ])("treats %s as complex", (cmd, reason) => {
    expect(classifyCommand(cmd)).toEqual({ kind: "complex", reason });
  });
  it("keeps a quoted operator inside one word", () => {
    expect(classifyCommand(`git log --grep="a|b&c"`)).toEqual({ kind: "simple", program: "git", args: ["log", "--grep=a|b&c"] });
  });
});

describe("sniffFormat", () => {
  it("recognises machine formats and binary", () => {
    expect(sniffFormat('{"a":1}')).toBe("json");
    expect(sniffFormat('{"a":1}\n{"b":2}\n')).toBe("ndjson");
    expect(sniffFormat("<?xml version='1.0'?><a/>")).toBe("xml");
    expect(sniffFormat("a,b,c\n1,2,3\n4,5,6\n")).toBe("csv");
    expect(sniffFormat("ab\u0000cd")).toBe("binary");
    expect(sniffFormat("plain text\nsecond line")).toBe("text");
  });
});

describe("optimizeOutput", () => {
  it("condenses cargo progress, keeps the outcome and exit-relevant lines, and says it is lossy with the original reachable", () => {
    const r = optimizeOutput(base({ command: "cargo build", text: cargoOk(80) }));
    expect(r.applied).toBe("optimized");
    expect(r.filterName).toBe("cargo");
    expect(r.lossy).toBe(true);
    expect(r.complete).toBe(false);
    expect(r.rawMaskedArtifactId).toBe("art-1");
    expect(r.text).toContain("Finished");
    expect(r.text).not.toContain("Compiling crate-10");
    expect(r.responseBytes).toBeLessThan(r.originalBytes);
  });

  it("keeps compiler errors and failing tests of a cargo run", () => {
    const text = cargoOk(60).replace("    Finished `dev` profile [unoptimized] target(s) in 3.21s\n", "") + "error[E0425]: cannot find value `x` in this scope\n --> src/lib.rs:3:5\nerror: could not compile `crate-1` (lib) due to 1 previous error\n";
    const r = optimizeOutput(base({ command: "cargo check", exitCode: 101, text }));
    expect(r.applied).toBe("optimized");
    expect(r.text).toContain("error[E0425]");
    expect(r.text).toContain("could not compile");
  });

  it.each([
    ["cargo build | tee log", "piped"],
    ["cargo build && echo ok", "compound"],
    ["cargo build --message-format=json", "structured"],
    ["git status --porcelain", "structured"],
  ])("passes %s through (%s)", (command, reason) => {
    const r = optimizeOutput(base({ command, text: cargoOk(80) }));
    expect(r.applied).toBe("passthrough");
    expect(r.reason).toBe(reason);
    expect(r.text).toBe(cargoOk(80));
  });

  it("never alters JSON, truncated or short output and honours raw", () => {
    const json = JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ i })) });
    expect(optimizeOutput(base({ command: "cargo test", text: json })).reason).toBe("structured");
    expect(optimizeOutput(base({ command: "cargo build", text: cargoOk(80), sourceComplete: false })).reason).toBe("truncated");
    expect(optimizeOutput(base({ command: "cargo build", text: cargoOk(2) })).reason).toBe("short");
    const raw = optimizeOutput(base({ command: "cargo build", text: cargoOk(80), outputMode: "raw" }));
    expect(raw).toMatchObject({ applied: "raw", reason: "raw_requested", lossy: false, text: cargoOk(80) });
  });

  it("does not offer a lossy answer in auto mode when the original was not stored, but does when optimized is forced", () => {
    const text = cargoOk(80);
    const auto = optimizeOutput(base({ command: "cargo build", text }));
    expect(auto.applied).toBe("optimized");
    const noArtifact: OutputRequest = { command: "cargo build", exitCode: 0, text, sourceComplete: true, outputMode: "auto" };
    expect(optimizeOutput(noArtifact).reason).toBe("no_original");
    const forced = optimizeOutput({ ...noArtifact, outputMode: "optimized" });
    expect(forced.applied).toBe("optimized");
    expect(forced.rawMaskedArtifactId).toBeUndefined();
  });

  it("drops git status hints but keeps every path and state", () => {
    const files = Array.from({ length: 60 }, (_, i) => `\tmodified:   src/file-${i}.ts`).join("\n");
    const text = `On branch main\nChanges not staged for commit:\n  (use "git add <file>..." to update what will be committed)\n  (use "git restore <file>..." to discard changes in working directory)\n${files}\n\nno changes added to commit (use "git add" and/or "git commit -a")\n`;
    const r = optimizeOutput(base({ command: "git status", text, outputMode: "optimized" }));
    expect(r.applied).toBe("optimized");
    expect(r.text).not.toContain('(use "git add <file>');
    for (let i = 0; i < 60; i++) expect(r.text).toContain(`src/file-${i}.ts`);
    expect(r.text).toContain("On branch main");
  });

  it("condenses a passing pytest run but keeps failures and the summary of a failing one", () => {
    const pass = "============ test session starts ============\nplatform win32 -- Python 3.12\nrootdir: C:/x\ncollected 300 items\n\n" + "tests/test_a.py " + ".".repeat(300) + " [100%]\n\n============ 300 passed in 1.20s ============\n" + " ".repeat(2048);
    const ok = optimizeOutput(base({ command: "pytest", text: pass, outputMode: "optimized" }));
    expect(ok.text).toContain("300 passed");
    expect(ok.text).not.toContain("rootdir");
    const fail = "============ test session starts ============\ncollected 5 items\n\ntests/test_a.py ..F.. [100%]\n\n============ FAILURES ============\n___ test_x ___\nE   assert 1 == 2\n\n============ short test summary info ============\nFAILED tests/test_a.py::test_x - assert 1 == 2\n============ 1 failed, 4 passed in 0.10s ============\n" + " ".repeat(2048);
    const bad = optimizeOutput(base({ command: "python -m pytest -x", exitCode: 1, text: fail, outputMode: "optimized" }));
    expect(bad.text).toContain("assert 1 == 2");
    expect(bad.text).toContain("FAILED tests/test_a.py::test_x");
    expect(bad.text).toContain("1 failed, 4 passed");
  });

  it("keeps diagnostics under a token budget and refuses to drop them when they alone do not fit", () => {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i} of ordinary output padding padding`).join("\n");
    const text = `${body}\nerror: the one that matters\n${body}\n`;
    const r = optimizeOutput(base({ command: "make", text, maxOutputTokens: 512 }));
    expect(r.applied).toBe("optimized");
    expect(r.text).toContain("error: the one that matters");
    expect(r.responseBytes).toBeLessThan(r.originalBytes / 2);
    const errors = Array.from({ length: 600 }, (_, i) => `error: failure number ${i} with some detail attached`).join("\n");
    const kept = optimizeOutput(base({ command: "make", text: errors, maxOutputTokens: 256 }));
    expect(kept.applied).toBe("passthrough");
    expect(kept.text).toBe(errors);
  });
});
