// The stack-trace reader: which positions it finds in pasted output, and which workspace files a path may mean.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { WorkspaceRoot } from "@codemcp/protocol";
import { frameCandidates, headline, nameSuffix, parseFrames, stripAnsi } from "../src/workspace/stack-frames.js";

const base = resolve("/work/proj");
const roots: WorkspaceRoot[] = [{ name: "r0", uri: pathToFileURL(base).toString(), scheme: "file", authority: "", index: 0 }];
const at = (text: string) => parseFrames(text).map((f) => [f.file, f.line, f.column]);

describe("parseFrames", () => {
  it.each([
    ["Node with a function", "    at run (C:\\Program Files (x86)\\app\\main.js:10:7)", "C:\\Program Files (x86)\\app\\main.js", 10, 7],
    ["Node without a function", "    at async /srv/app/main.ts:3:1", "/srv/app/main.ts", 3, 1],
    ["a file URL", "    at file:///srv/app/main.mjs:4:2", "file:///srv/app/main.mjs", 4, 2],
    ["Python", '  File "/srv/app/x.py", line 12, in <module>', "/srv/app/x.py", 12, undefined],
    ["a Rust compiler span", "  --> src/lib.rs:8:5", "src/lib.rs", 8, 5],
    ["a Rust panic", "thread 'main' panicked at src/main.rs:4:9:", "src/main.rs", 4, 9],
    ["the TypeScript compiler", "src/a.ts(7,13): error TS2322: nope", "src/a.ts", 7, 13],
    ["a plain position", "FAIL test/a.test.ts:22", "test/a.test.ts", 22, undefined],
  ])("reads %s", (_name, line, file, row, column) => {
    expect(at(line)).toEqual([[file, row, column]]);
  });

  it("finds no frame in a URL or a clock time", () => {
    expect(at("see http://example.com/app.js:1:2 and (https://x.dev/a.ts:3)")).toEqual([]);
    expect(at("12:30:45 server started")).toEqual([]);
  });

  it("puts the innermost Python frame first and names the last line", () => {
    const text = 'Traceback (most recent call last):\n  File "a.py", line 1, in <module>\n  File "b.py", line 2, in f\nValueError: bad\n';
    expect(at(text).map((f) => f[0])).toEqual(["b.py", "a.py"]);
    expect(headline(text)).toBe("ValueError: bad");
  });

  it("names the error, not the source line Node prints above it", () => {
    expect(headline('/srv/a.js:2\n  throw new TypeError("boom");\n  ^\n\nTypeError: boom\n    at f (/srv/a.js:2:9)')).toBe("TypeError: boom");
  });

  it("reads .NET, MSVC and PHP positions", () => {
    expect(at("   at App.Program.Main() in C:\\my src\\Program.cs:line 12")).toEqual([["C:\\my src\\Program.cs", 12, undefined]]);
    expect(at("src\\main.cpp(8): error C2065: x")).toEqual([["src\\main.cpp", 8, undefined]]);
    expect(at("Program.cs(12,5): error CS0103: x")).toEqual([["Program.cs", 12, 5]]);
    expect(at("Parse error: syntax error in /srv/app/index.php on line 3")).toEqual([["/srv/app/index.php", 3, undefined]]);
    expect(at("#0 /srv/app/a.php(12): foo()")).toEqual([["/srv/app/a.php", 12, undefined]]);
    expect(at("see notes.txt(3) for details")).toEqual([]);
  });

  it("names the suffix a file must have only for relative paths", () => {
    const of = (text: string) => nameSuffix(parseFrames(text)[0]!);
    expect(of("\tat com.acme.Main.run(Main.java:14)")).toBe("com/acme/Main.java");
    expect(of("\tat app//com.acme.Main$Inner.<init>(Main.java:3)")).toBe("com/acme/Main.java");
    expect(of("\tat MainKt.main(Main.kt:3)")).toBe("Main.kt");
    expect(of("./lib/a.rb:3:in `foo'")).toBe("lib/a.rb");
    for (const text of ["/srv/app/main.go:8:2", "C:\\x\\a.py:3", "../a.rb:3"]) expect(of(text)).toBeUndefined();
  });

  it("removes terminal colours before reading", () => {
    expect(at(stripAnsi("\u001b[31m--> src/lib.rs:8:5\u001b[0m"))).toEqual([["src/lib.rs", 8, 5]]);
  });

  it("skips a megabyte line quickly", () => {
    const start = performance.now();
    expect(parseFrames(`${"a.".repeat(512 * 1024)}\n  --> src/lib.rs:1:1`)).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("frameCandidates", () => {
  const inside = resolve(base, "src/a.ts");
  it("places absolute, file-URL and relative paths inside the root", () => {
    for (const file of [inside, pathToFileURL(inside).toString(), "./src/a.ts", "src\\a.ts"]) expect(frameCandidates(file, roots, false), file).toEqual([{ root: 0, path: "src/a.ts" }]);
  });

  it("gives nothing for a path that leaves the roots", () => {
    for (const file of [resolve("/elsewhere/a.ts"), "../a.ts", `${inside}/../../../a.ts`, "node:internal/modules/loader", "<string>"]) expect(frameCandidates(file, roots, false), file).toEqual([]);
  });
});
