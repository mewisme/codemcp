import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@codemcp/protocol";
import { describe, expect, it } from "vitest";
import { loadNative } from "../src/workspace/native.js";
import { classifyCommand, minimizeOf, optimizeOutput, sniffFormat, type Minimizer, type OutputRequest } from "../src/workspace/output-intel.js";

// The REAL native module: its minimizer is the only source of condensed output.
const here = dirname(fileURLToPath(import.meta.url));
const nativeApi = loadNative(resolve(here, ".."), join(tmpdir(), "cm-intel-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch }).api;
const minimize = minimizeOf(nativeApi);

const base = (over: Partial<OutputRequest>): OutputRequest => ({ command: "echo", exitCode: 0, text: "", sourceComplete: true, outputMode: "auto", rawMaskedArtifactId: "art-1", minimize, ...over });
const cargoOk = (n: number): string => Array.from({ length: n }, (_, i) => `   Compiling crate-${i} v0.1.${i} (C:\\work\\crate-${i})`).join("\n") + "\n    Finished `dev` profile [unoptimized] target(s) in 3.21s\n";

describe("classifyCommand", () => {
  it("accepts a simple command and strips env assignments and exe suffixes", () => {
    // A backslash is a path separator on Windows and an escape character in POSIX shell text.
    const exe = process.platform === "win32" ? "C:\\bin\\cargo.exe" : "/usr/bin/cargo.exe";
    expect(classifyCommand(`CI=1 ${exe} test -p x`)).toEqual({ kind: "simple", program: "cargo", args: ["test", "-p", "x"] });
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

describe("minimizeOf", () => {
  it("is absent without a native module or with one that predates the minimizer", () => {
    expect(minimizeOf(undefined)).toBeUndefined();
    expect(minimizeOf({})).toBeUndefined();
  });
  it("reports a run without an exit code as -1", () => {
    const seen: number[] = [];
    const m = minimizeOf({ minimizeOutput: (_c, t, e) => { seen.push(e); return { text: t, changed: false, filter: "x" }; } });
    m?.("make", "out", null);
    m?.("make", "out", 3);
    expect(seen).toEqual([-1, 3]);
  });
});

describe("optimizeOutput guards", () => {
  const rewrite: Minimizer = (_c, t) => ({ text: t.slice(0, 20), changed: true, filter: "stub" });
  const big = "x".repeat(4000);

  it("uses what the minimizer returns, and says it is lossy with the original reachable", () => {
    const r = optimizeOutput(base({ command: "make", text: big, minimize: rewrite }));
    expect(r).toMatchObject({ applied: "optimized", filterName: "stub", filterSource: "codemcp-minimizer", lossy: true, complete: false, rawMaskedArtifactId: "art-1", responseBytes: 20, originalBytes: 4000 });
  });

  it("never calls the minimizer for raw, truncated, short, structured, binary or piped output", () => {
    let calls = 0;
    const counting: Minimizer = (c, t, e) => { calls++; return rewrite(c, t, e); };
    const json = JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ i })) });
    expect(optimizeOutput(base({ command: "make", text: big, outputMode: "raw", minimize: counting })).reason).toBe("raw_requested");
    expect(optimizeOutput(base({ command: "make", text: big, sourceComplete: false, minimize: counting })).reason).toBe("truncated");
    expect(optimizeOutput(base({ command: "make", text: "short", minimize: counting })).reason).toBe("short");
    expect(optimizeOutput(base({ command: "cargo test", text: json, minimize: counting })).reason).toBe("structured");
    expect(optimizeOutput(base({ command: "make", text: "ab\u0000cd" + big, minimize: counting })).reason).toBe("binary");
    expect(optimizeOutput(base({ command: "cargo build | tee log", text: big, minimize: counting })).reason).toBe("piped");
    expect(optimizeOutput(base({ command: "cargo build && echo ok", text: big, minimize: counting })).reason).toBe("compound");
    expect(optimizeOutput(base({ command: "cargo build --message-format=json", text: big, minimize: counting })).reason).toBe("structured");
    expect(optimizeOutput(base({ command: "git status --porcelain", text: big, minimize: counting })).reason).toBe("structured");
    expect(calls).toBe(0);
  });

  it("passes the text through when the minimizer keeps it, or when there is no minimizer", () => {
    const keep: Minimizer = (_c, t) => ({ text: t, changed: false, filter: "unknown" });
    expect(optimizeOutput(base({ command: "make", text: big, minimize: keep })).reason).toBe("unknown");
    expect(optimizeOutput(base({ command: "make", text: big, minimize: undefined })).reason).toBe("unknown");
  });

  it("does not offer a lossy answer in auto mode when the original was not stored, but does when optimized is forced", () => {
    const noArtifact: OutputRequest = { command: "make", exitCode: 0, text: big, sourceComplete: true, outputMode: "auto", minimize: rewrite };
    expect(optimizeOutput(noArtifact).reason).toBe("no_original");
    const forced = optimizeOutput({ ...noArtifact, outputMode: "optimized" });
    expect(forced.applied).toBe("optimized");
    expect(forced.rawMaskedArtifactId).toBeUndefined();
  });

  it("keeps a result that saves too little only when optimized is forced", () => {
    const barely: Minimizer = (_c, t) => ({ text: t.slice(0, 3800), changed: true, filter: "stub" });
    expect(optimizeOutput(base({ command: "make", text: big, minimize: barely })).reason).toBe("not_worth_it");
    expect(optimizeOutput(base({ command: "make", text: big, minimize: barely, outputMode: "optimized" })).applied).toBe("optimized");
  });

  it("keeps diagnostics under a token budget and refuses to drop them when they alone do not fit", () => {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i} of ordinary output padding padding`).join("\n");
    const text = `${body}\nerror: the one that matters\n${body}\n`;
    const r = optimizeOutput(base({ command: "some-unknown-tool", text, maxOutputTokens: 512 }));
    expect(r.applied).toBe("optimized");
    expect(r.text).toContain("error: the one that matters");
    expect(r.responseBytes).toBeLessThan(r.originalBytes / 2);
    const errors = Array.from({ length: 600 }, (_, i) => `error: failure number ${i} with some detail attached`).join("\n");
    const kept = optimizeOutput(base({ command: "some-unknown-tool", text: errors, maxOutputTokens: 256 }));
    expect(kept.applied).toBe("passthrough");
    expect(kept.text).toBe(errors);
  });
});

describe("a token budget and lines too long for it", () => {
  it.each([["", 1], ["\n", 1], ["\n", 3]])("keeps the first and the last characters (line end %j, %i lines)", (end, count) => {
    const line = `start ${"x".repeat(20_000)} finish`;
    const text = Array.from({ length: count }, () => line).join("\n") + end;
    const r = optimizeOutput(base({ command: "some-unknown-tool", text, outputMode: "optimized", maxOutputTokens: 256 }));
    expect(r.applied).toBe("optimized");
    expect(r.text.startsWith("start xxx")).toBe(true);
    expect(r.text.trimEnd().endsWith("xxx finish")).toBe(true);
    expect(r.text).toMatch(/\[… \d+ character\(s\) omitted …\]/);
    expect(r.text.length).toBeLessThanOrEqual(1024);
  });

  it("splits no character", () => {
    for (const pad of ["", "a"]) {
      const r = optimizeOutput(base({ command: "some-unknown-tool", text: pad + "\u{1f600}".repeat(5000), maxOutputTokens: 256 }));
      expect(r.applied).toBe("optimized");
      expect(r.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
  });
});

describe("optimizeOutput with the native minimizer", () => {
  it("is loaded from the staged native module", () => {
    expect(minimize).toBeTypeOf("function");
  });

  it("condenses cargo progress and keeps the outcome", () => {
    const r = optimizeOutput(base({ command: "cargo build", text: cargoOk(80) }));
    expect(r.applied).toBe("optimized");
    expect(r.filterSource).toBe("codemcp-minimizer");
    expect(r.lossy).toBe(true);
    expect(r.text).not.toContain("Compiling crate-10");
    expect(r.responseBytes).toBeLessThan(r.originalBytes);
  });

  it("keeps compiler errors of a failing cargo run", () => {
    const text = cargoOk(60).replace("    Finished `dev` profile [unoptimized] target(s) in 3.21s\n", "") + "error[E0425]: cannot find value `x` in this scope\n --> src/lib.rs:3:5\nerror: could not compile `crate-1` (lib) due to 1 previous error\n";
    const r = optimizeOutput(base({ command: "cargo check", exitCode: 101, text }));
    expect(r.applied).toBe("optimized");
    expect(r.text).toContain("error[E0425]");
  });

  it("folds a passing cargo test run and keeps the failures of a failing one", () => {
    const cases = Array.from({ length: 120 }, (_, i) => `test suite::case_${i} ... ok`).join("\n");
    const ok = optimizeOutput(base({ command: "cargo test", text: `${cases}\ntest result: ok. 120 passed; 0 failed; 1 ignored; 0 measured; 3 filtered out; finished in 0.50s\n` }));
    expect(ok.text).toContain("120 passed");
    expect(ok.text).not.toContain("case_7 ");
    const bad = optimizeOutput(base({ command: "cargo test --workspace", exitCode: 101, text: `${cases}\ntest suite::bad ... FAILED\n\nfailures:\n\n---- suite::bad stdout ----\nthread 'suite::bad' panicked at src/lib.rs:9:5:\nassertion failed\n\nfailures:\n    suite::bad\n\ntest result: FAILED. 120 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.50s\n` }));
    expect(bad.text).toContain("assertion failed");
    expect(bad.text).toContain("test result: FAILED");
  });

  // One failed run per tool: ordinary progress around a decisive line the tool's filter need not know.
  const failures: [command: string, exit: number, progress: string, cause: string][] = [
    ["cargo build", 101, "   Compiling crate v0.1.", "error: linking with `cc` failed: exit status: 1"],
    ["cargo test", 101, "test suite::case ... ok", "error: test failed, to rerun pass `--lib`"],
    ["go build ./...", 1, "go: downloading example.com/mod v1.0.", "/usr/bin/ld: cannot find -lsqlite3: No such file or directory"],
    ["go test ./...", 1, "ok  \texample.com/pkg\t0.01s", "panic: runtime error: index out of range [3] with length 3"],
    ["./gradlew build", 1, "> Task :compileJava", "Could not resolve com.example:lib:1.2.3, repository unreachable"],
    ["mvn package", 1, "[INFO] Building module", "[ERROR] Failed to execute goal: Source option 5 is no longer supported"],
    ["dotnet build", 1, "  Restored project.csproj", "MSBUILD : error MSB1009: Project file does not exist."],
    ["cmake --build .", 1, "[ 10%] Building CXX object a.cpp.o", "main.cpp:(.text+0x5): undefined reference to `foo()'"],
    ["ninja", 1, "[1/200] Building C object", "ninja: error: loading 'build.ninja': No such file or directory"],
    ["pytest", 3, "tests/test_a.py ......", "INTERNALERROR> ImportError: cannot import name 'x' from 'conftest'"],
    ["rspec", 1, "  does the ordinary thing", "LoadError: cannot load such file -- spec_helper_missing"],
    ["rake build", 1, "compiling part", "rake aborted! Don't know how to build task 'assets:pack'"],
    ["npx jest", 1, "PASS src/a.test.ts", "Test suite failed to run: Cannot find module './gone' from 'src/b.test.ts'"],
    ["npx vitest run", 1, " \u2713 src/a.test.ts (3 tests)", "Error: No test suite found in file src/empty.test.ts"],
    ["npx tsc -p .", 2, "TSFILE: out/a.js", "error TS5058: The specified path does not exist: 'tsconfig.gone.json'."],
    ["npx eslint .", 2, "checked file", "Oops! ConfigError: ESLint couldn't find the plugin \"eslint-plugin-gone\"."],
    ["npm install", 1, "npm http fetch GET 200 https://registry/x", "npm error code ERESOLVE could not resolve peer dep"],
    ["pnpm install", 1, "Progress: resolved 10, reused 10", "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\""],
    ["pip install x", 1, "Collecting package", "ERROR: Could not find a version that satisfies the requirement x"],
    ["bundle install", 5, "Using gem 1.", "Gem::Ext::BuildError: ERROR: Failed to build gem native extension."],
    ["docker build .", 1, "#5 extracting sha256:abc", "failed to solve: process \"/bin/sh -c make\" did not complete: exit code: 2"],
    ["kubectl apply", 1, "deployment.apps/web unchanged", "error: unable to recognize \"x.yaml\": no matches for kind \"Foo\""],
    ["helm repo update", 1, "...Successfully got an update from the \"a\" chart repository", "Error: repo gone not found"],
    ["terraform apply", 1, "aws_vpc.main: Refreshing state... [id=vpc]", "Error: Invalid provider configuration"],
    ["make", 2, "gcc -c -O2 unit.c", "ld: symbol(s) not found for architecture arm64"],
    ["just build", 1, "building part", "error: Recipe `build` failed on line 12 with exit code 1"],
    ["turbo build", 1, "app:build: compiled part", "web#build: command (/work/web) exited (1), Failed"],
    ["ansible-playbook site.yml", 2, "changed: [web01]", "fatal: [web02]: UNREACHABLE! => {\"msg\": \"Permission denied\"}"],
    ["gcc main.c", 1, "main.c: In function 'main':", "main.c:9:1: error: expected ';' before '}' token"],
    ["rustc main.rs", 1, "  |", "  = note: undefined reference to `missing_symbol'"],
    ["brew install foo", 1, "==> Downloading https://example.com/bottle", "Error: No available formula with the name \"foo\"."],
    ["composer install", 2, "  - Installing symfony/part", "Your requirements could not be resolved: conflict with php 7.4"],
    ["uv pip install x", 1, " + package==1.0.", "error: Failed to fetch: `https://pypi.org/simple/x/`"],
    ["gh run view", 1, "\u2713 step done", "could not find any workflow run: HTTP 404: Not Found"],
    ["aws s3 sync . s3://b", 1, "upload: ./a to s3://b/a", "fatal error: Unable to locate credentials"],
    ["psql -f x.sql", 3, "INSERT 0 1", "psql:x.sql:9: ERROR:  relation \"users\" does not exist"],
  ];
  it.each(failures)("keeps the decisive line of a failed `%s`", (command, exitCode, progress, cause) => {
    const lines = Array.from({ length: 240 }, (_, i) => `${progress} ${i}`);
    for (const at of [0, 120, 240]) {
      const text = [...lines.slice(0, at), cause, ...lines.slice(at)].join("\n") + "\n";
      expect(optimizeOutput(base({ command, exitCode, text })).text).toContain(cause);
    }
  });

  it("does not answer a failed run of an unknown shape with nothing", () => {
    const text = Array.from({ length: 60 }, (_, i) => `a line no filter has seen, with number ${i} at its end`).join("\n") + "\n";
    expect(optimizeOutput(base({ command: "./gradlew build", exitCode: 1, text })).text).toContain("number 59 at its end");
  });

  it("drops git status hints, keeps the paths it lists and says how many it left out", () => {
    const files = Array.from({ length: 60 }, (_, i) => `\tmodified:   src/file-${i}.ts`).join("\n");
    const text = `On branch main\nChanges not staged for commit:\n  (use "git add <file>..." to update what will be committed)\n  (use "git restore <file>..." to discard changes in working directory)\n${files}\n\nno changes added to commit (use "git add" and/or "git commit -a")\n`;
    const r = optimizeOutput(base({ command: "git status", text, outputMode: "optimized" }));
    expect(r.applied).toBe("optimized");
    expect(r.text).not.toContain('(use "git add <file>');
    for (let i = 0; i < 40; i++) expect(r.text).toContain(`src/file-${i}.ts`);
    expect(r.text).toContain("[…20 paths elided…]");
    expect(r.text).toContain("main");
    expect(r.rawMaskedArtifactId).toBe("art-1");
  });

  it("keeps the failures and the summary of a failing pytest run", () => {
    const fail = "============ test session starts ============\ncollected 5 items\n\ntests/test_a.py ..F.. [100%]\n\n============ FAILURES ============\n___ test_x ___\nE   assert 1 == 2\n\n============ short test summary info ============\nFAILED tests/test_a.py::test_x - assert 1 == 2\n============ 1 failed, 4 passed in 0.10s ============\n" + "padding line\n".repeat(100);
    const r = optimizeOutput(base({ command: "python -m pytest -x", exitCode: 1, text: fail, outputMode: "optimized" }));
    expect(r.applied).toBe("optimized");
    expect(r.text).toContain("assert 1 == 2");
    expect(r.text).toContain("FAILED tests/test_a.py::test_x");
    expect(r.text).toContain("1 failed, 4 passed");
  });

  it("passes through a command with no filter, and anything piped or chained", () => {
    const text = Array.from({ length: 200 }, (_, i) => `ordinary line ${i} of output`).join("\n");
    expect(optimizeOutput(base({ command: "some-unknown-tool --flag", text })).applied).toBe("passthrough");
    expect(optimizeOutput(base({ command: "cargo build | tee log", text: cargoOk(80) }))).toMatchObject({ applied: "passthrough", reason: "piped" });
    expect(optimizeOutput(base({ command: "cargo build && echo ok", text: cargoOk(80) }))).toMatchObject({ applied: "passthrough", reason: "compound" });
  });
});
