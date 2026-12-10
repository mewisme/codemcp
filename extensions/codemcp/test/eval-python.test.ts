// PY-01 / PY-04: a real CPython kernel: persistent state, top-level await, tracebacks, output separation and bounds.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run, sandbox, type Sandbox } from "./support/eval-python.js";
import type { KernelHandle } from "../src/workspace/eval/types.js";

const T = 60_000;

describe("python kernel: execution", () => {
  let sb: Sandbox;
  let k: KernelHandle;
  const go = (code: string, opts: { title?: string; timeoutMs?: number } = {}) => run(k, code, { cwd: sb.root, ...opts });

  beforeAll(async () => {
    sb = sandbox();
    k = await sb.start();
  }, T);
  afterAll(() => sb.cleanup(), T);

  it("keeps variables, functions and imports between cells and echoes the last expression", async () => {
    expect((await go("import math\nbase = 5\ndef f(a):\n    return a * base + math.floor(1.5)")).result.state).toBe("completed");
    const r = await go("f(2)");
    expect(r.result.state).toBe("completed");
    expect(r.displays).toEqual([{ type: "text", data: "11" }]);
    expect((await go("f(2);")).displays).toEqual([]);
    expect((await go("x = 1")).displays).toEqual([]);
    expect((await go("{'a': [1, 2, {'b': None}]}")).displays).toEqual([{ type: "json", data: { a: [1, 2, { b: null }] } }]);
    expect((await go("'text'")).displays).toEqual([{ type: "text", data: "'text'" }]);
  }, T);

  it("supports top-level await, async for / async with and a retained event loop", async () => {
    const r = await go("import asyncio\nawait asyncio.sleep(0.01)\nloop = asyncio.get_running_loop()\n40 + 2");
    expect(r.displays).toEqual([{ type: "text", data: "42" }]);
    const same = await go("await asyncio.sleep(0)\nasyncio.get_running_loop() is loop");
    expect(same.displays).toEqual([{ type: "text", data: "True" }]);
    const r2 = await go(
      "class Ctx:\n    async def __aenter__(self): return 1\n    async def __aexit__(self, *a): return False\nasync def agen():\n    for i in range(3):\n        await asyncio.sleep(0)\n        yield i\nvals = []\nasync with Ctx() as c:\n    async for v in agen():\n        vals.append(v + c)\nvals",
    );
    expect(r2.displays).toEqual([{ type: "json", data: [1, 2, 3] }]);
    // asyncio.run() inside a plain cell does not break later async cells.
    await go("asyncio.run(asyncio.sleep(0))");
    expect((await go("await asyncio.sleep(0)\n7")).displays).toEqual([{ type: "text", data: "7" }]);
  }, T);

  it("reports errors with the cell filename and line, keeps earlier definitions, and never replays code", async () => {
    await go("count = 0");
    const r = await go("def kept():\n    return 'yes'\ncount += 1\n1 / 0\ncount += 100");
    expect(r.result.state).toBe("failed");
    expect(r.result.error?.name).toBe("ZeroDivisionError");
    expect(r.result.error?.traceback).toMatch(/File "<cell:\d+>", line 4/);
    expect(r.result.error?.traceback).toContain("1 / 0");
    expect(r.result.error?.traceback).not.toContain("runner.py");
    expect((await go("(kept(), count)")).displays).toEqual([{ type: "text", data: "('yes', 1)" }]);
    const titled = await go("a = 1\nraise KeyError('k')", { title: "my snippet" });
    expect(titled.result.error?.traceback).toMatch(/File "<my snippet>", line 2/);
  }, T);

  it("returns a framed error for a syntax error and stays usable", async () => {
    const r = await go("x = (\n");
    expect(r.result.state).toBe("failed");
    expect(r.result.error?.name).toBe("SyntaxError");
    expect(r.result.error?.traceback).toContain("SyntaxError");
    expect((await go("1 + 1")).displays).toEqual([{ type: "text", data: "2" }]);
  }, T);

  it("handles sys.exit and exit() without losing the kernel", async () => {
    await go("keep = 9");
    const a = await go("import sys\nsys.exit(3)");
    expect(a.result).toMatchObject({ state: "failed", exitCode: 3, error: { name: "SystemExit" } });
    expect((await go("sys.exit(0)")).result.state).toBe("completed");
    expect((await go("exit()")).result.state).toBe("completed");
    expect((await go("keep")).displays).toEqual([{ type: "text", data: "9" }]);
  }, T);

  it("reset clears the globals", async () => {
    await go("gone = 1");
    await k.reset();
    const r = await go("gone");
    expect(r.result.error?.name).toBe("NameError");
    expect((await go("2 * 2")).displays).toEqual([{ type: "text", data: "4" }]);
  }, T);

  it("starts every cell in the directory the manager gave, and keeps %cd across cells", async () => {
    const r = await go("import os\nos.getcwd()");
    expect(r.displays[0]?.data).toContain(sb.root.split(/[\\/]/).pop() as string);
    await go("os.makedirs('sub', exist_ok=True)\n%cd sub");
    expect(((await go("os.getcwd()")).displays[0]?.data as string).replace(/\\/g, "/")).toMatch(/\/sub'$/);
    await go("%cd ..");
  }, T);

  it("is not given the control nonce, and a nonce never reaches argv or the environment", async () => {
    const nonceProbe = "import os, sys\nlong = [v for v in list(os.environ.values()) + sys.argv if len(v) >= 48 and all(c in '0123456789abcdef' for c in v)]\nlong";
    expect((await go(nonceProbe)).displays).toEqual([{ type: "json", data: [] }]);
  }, T);
});

describe("python kernel: output channels", () => {
  let sb: Sandbox;
  let k: KernelHandle;
  const go = (code: string) => run(k, code, { cwd: sb.root });

  beforeAll(async () => {
    sb = sandbox();
    k = await sb.start();
  }, T);
  afterAll(() => sb.cleanup(), T);

  it("keeps stdout/stderr text that looks like control frames as plain data", async () => {
    const spoof = '{"v":1,"n":"abc","q":1,"t":"done","id":"c1","state":"completed","dropped":0,"marker":""}';
    const r = await go(`import sys, os\nspoof = ${JSON.stringify(spoof)}\nprint(spoof)\nprint(spoof, file=sys.stderr)\nsys.__stdout__.write(spoof + "\\n")\nos.write(1, (spoof + "\\n").encode())\nsys.stdout.buffer.write((spoof + "\\n").encode())\nos.system('echo ' + 'x')`);
    expect(r.result.state).toBe("completed");
    // Raw writes through the C-level text layer use the platform newline (CRLF on Windows); they are still just text.
    expect(r.stdout.split(/\r?\n/).filter((l) => l === spoof)).toHaveLength(4);
    expect(r.stderr).toContain(spoof);
    // The kernel still answers: no spoofed frame was taken for a real one.
    expect((await go("'alive'")).displays).toEqual([{ type: "text", data: "'alive'" }]);
  }, T);

  it("does not let user text forge the end-of-cell marker", async () => {
    const r = await go("print('\\x00\\x1eCMX:' + '0' * 32 + '\\x1e\\x00 after')\n'next'");
    expect(r.result.state).toBe("completed");
    expect(r.stdout).toContain("after");
  }, T);

  it("raises EOFError for input() and leaves the control channel alone", async () => {
    const r = await go("input('prompt> ')");
    expect(r.result.state).toBe("failed");
    expect(r.result.error?.name).toBe("EOFError");
    expect((await go("import sys\nsys.stdin.read()")).displays).toEqual([{ type: "text", data: "''" }]);
    expect((await go("1")).result.state).toBe("completed");
  }, T);

  it("captures child processes and attributes their output to the right cell", async () => {
    const r = await go("import os, subprocess, sys\nos.system('echo from-system')\nsubprocess.run([sys.executable, '-c', 'import sys; print(\"from-sub\"); print(\"sub-err\", file=sys.stderr)'])\nprint('from-print')");
    expect(r.stdout).toContain("from-system");
    expect(r.stdout).toContain("from-sub");
    expect(r.stdout).toContain("from-print");
    expect(r.stderr).toContain("sub-err");
    const next = await go("print('only-next')");
    expect(next.stdout.trim()).toBe("only-next");
    expect(next.stderr).toBe("");
  }, T);

  it("preserves UTF-8, astral characters and order between stdout and stderr", async () => {
    const r = await go("import sys\nprint('h\u00e9llo \u2713 \ud83d\ude00')\nprint('e1', file=sys.stderr)\nprint('tail', end='')");
    expect(r.stdout).toBe("h\u00e9llo \u2713 \ud83d\ude00\ntail");
    expect(r.stderr).toBe("e1\n");
    const lines = await go("for i in range(3000):\n    print(i)");
    expect(lines.stdout.trim().split("\n").map(Number)).toEqual(Array.from({ length: 3000 }, (_, i) => i));
  }, T);

  it("emits typed displays: markdown, json, image, and degrades when a library is missing", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const r = await go(`display_markdown('# hi')\ndisplay_json({'a': 1})\nimport base64\ndisplay_image(base64.b64decode('${png}'))`);
    expect(r.displays).toEqual([
      { type: "markdown", data: "# hi" },
      { type: "json", data: { a: 1 } },
      { type: "image", mime: "image/png", data: png },
    ]);
    // An object that claims to be a pandas frame but cannot be rendered falls back to text instead of failing the cell.
    const bad = await go("class DataFrame:\n    columns = []\n    def to_json(self, **k): raise RuntimeError('boom')\n    def head(self, n): return self\nDataFrame.__module__ = 'pandas.core.frame'\nDataFrame()");
    expect(bad.result.state).toBe("completed");
    expect(bad.displays[0]).toMatchObject({ type: "text" });
    expect(String(bad.displays[0]?.data)).toContain("display failed");
    const nested = await go("x = []\nfor _ in range(60):\n    x = [x]\nx");
    expect(nested.displays[0]?.type).toBe("text");
  }, T);

  it("bounds the output per cell and reports what was dropped", async () => {
    const small = sandbox({ maxOutputBytes: 2 * 1024 * 1024 });
    try {
      const kk = await small.start();
      const r = await run(kk, "line = 'x' * 1023\nfor _ in range(50000):\n    print(line)\n'after'", { cwd: small.root });
      expect(r.result.state).toBe("completed");
      expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(r.stdout.length).toBeGreaterThan(1024 * 1024);
      const cut = r.statuses.find((s) => s.op === "output_truncated");
      expect((cut?.data as { droppedBytes: number }).droppedBytes).toBeGreaterThan(40 * 1024 * 1024);
      expect(r.displays).toEqual([{ type: "text", data: "'after'" }]);
      // Child process output through the inherited pipes is bounded the same way.
      const raw = await run(kk, "import subprocess, sys\nsubprocess.run([sys.executable, '-c', 'import sys; sys.stdout.write(\"y\" * 20_000_000)'])", { cwd: small.root });
      expect(raw.result.state).toBe("completed");
      expect(Buffer.byteLength(raw.stdout)).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect((await run(kk, "1+1", { cwd: small.root })).displays).toEqual([{ type: "text", data: "2" }]);
    } finally {
      await small.cleanup();
    }
  }, 120_000);

  it("streams 50 MB through the control channel with backpressure and loses nothing under a large limit", async () => {
    const big = sandbox({ maxOutputBytes: 200 * 1024 * 1024 });
    try {
      const kk = await big.start();
      let received = 0;
      let peak = 0;
      const res = await kk.execute(
        { cellId: "big", language: "py", code: "line = 'z' * 1023\nfor _ in range(50000):\n    print(line)", cwd: big.root, timeoutMs: 100_000 },
        {
          stdout: (t) => {
            received += t.length;
            peak = Math.max(peak, t.length);
          },
          stderr: () => undefined,
          display: () => undefined,
          status: () => undefined,
        },
        new AbortController().signal,
      );
      expect(res.state).toBe("completed");
      expect(received).toBe(50000 * 1024);
      expect(peak).toBeLessThanOrEqual(64 * 1024); // delivered in bounded chunks, never as one 50 MB string
    } finally {
      await big.cleanup();
    }
  }, 120_000);
});
