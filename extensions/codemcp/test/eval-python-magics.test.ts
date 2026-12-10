// PY-03: the documented magics do real work (and the refused forms are refused) on a real interpreter.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run, sandbox, writeWheel, type Sandbox } from "./support/eval-python.js";
import type { KernelHandle } from "../src/workspace/eval/types.js";

const T = 90_000;

describe("python kernel: magics", () => {
  let sb: Sandbox;
  let k: KernelHandle;
  const go = (code: string) => run(k, code, { cwd: sb.root });
  const text = (r: { displays: Array<{ data?: unknown }> }) => r.displays[0]?.data;

  beforeAll(async () => {
    sb = sandbox();
    k = await sb.start();
  }, T);
  afterAll(() => sb.cleanup(), T);

  it("%pwd, %cd, %ls and %env", async () => {
    mkdirSync(join(sb.root, "dir one"));
    writeFileSync(join(sb.root, "dir one", "a.txt"), "a");
    writeFileSync(join(sb.root, "top.txt"), "t");
    expect(String(text(await go("%pwd")))).toContain(sb.root.split(/[\\/]/).pop() as string);
    expect((await go("%cd 'dir one'\n%ls")).stdout).toBe("a.txt\n");
    await go("%cd ..");
    expect((await go("%ls")).stdout).toContain("dir one/");
    await go("%env CM_TEST_VAR=hello world");
    expect(text(await go("%env CM_TEST_VAR"))).toBe("'hello world'");
    expect((await go("import os\nos.environ['CM_TEST_VAR']")).displays[0]?.data).toBe("'hello world'");
    expect((await go("%env")).stdout).toContain("CM_TEST_VAR=hello world");
    expect((await go("%env NOPE_NOT_SET")).result.error?.name).toBe("KeyError");
  }, T);

  it("%time, %timeit, %%time and %%timeit", async () => {
    const t = await go("%time sum(range(1000))");
    expect(t.stdout).toMatch(/CPU time: .* wall time: /);
    expect(text(t)).toBe("499500"); // the timed statement is echoed like any other trailing expression
    const ti = await go("%timeit -n 50 -r 2 sum(range(100))");
    expect(ti.stdout).toMatch(/^50 loops, best of 2: .* per loop/);
    const cell = await go("%%time\nx = sum(range(10))\nx");
    expect(cell.stdout).toMatch(/CPU time/);
    expect(cell.displays).toEqual([{ type: "text", data: "45" }]);
    expect((await go("%%timeit -n 5 -r 1\nsum(range(10))")).stdout).toMatch(/^5 loops/);
  }, T);

  it("%who, %whos and %reset", async () => {
    await go("alpha = 1\nbeta = 'two'");
    expect((await go("%who")).stdout).toMatch(/alpha\s+beta/);
    const w = await go("%whos");
    expect(w.stdout).toMatch(/alpha\s+int\s+1/);
    expect(w.stdout).toMatch(/beta\s+str\s+'two'/);
    await go("%reset -f");
    expect((await go("alpha")).result.error?.name).toBe("NameError");
    expect((await go("%who")).stdout).toContain("empty");
  }, T);

  it("! runs a shell command and shows its output and failure status", async () => {
    const ok = await go("!echo shell-ok");
    expect(ok.stdout).toContain("shell-ok");
    const bad = await go("!exit 3");
    expect(bad.stderr).toContain("exit status 3");
    expect(bad.result.state).toBe("completed");
  }, T);

  it("%%bash works when bash exists and says so when it does not", async () => {
    const r = await go("%%bash\necho from-bash");
    if (r.result.state === "completed") expect(r.stdout).toContain("from-bash");
    else expect(r.result.error?.message).toMatch(/needs 'bash'/);
  }, T);

  it("%load reads a UTF-8 file with spaces under the workspace and executes it", async () => {
    const f = join(sb.root, "my folder", "h\u00e9llo.py");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "loaded_value = 'caf\u00e9 \u2713'\ndef loaded_fn():\n    return loaded_value\n", "utf8");
    expect((await go("%load 'my folder/h\u00e9llo.py'")).result.state).toBe("completed");
    expect(text(await go("loaded_fn()"))).toBe("'caf\u00e9 \u2713'");
    expect((await go("%load my folder/h\u00e9llo.py")).result.state).toBe("completed");
    // Errors inside the loaded file name that file.
    writeFileSync(join(sb.root, "bad.py"), "x = 1\nraise RuntimeError('inside')\n");
    const bad = await go("%load bad.py");
    expect(bad.result.error?.traceback).toContain("bad.py");
    expect(bad.result.error?.traceback).toMatch(/line 2/);
  }, T);

  it("%load refuses paths outside the workspace, including .. and symlinks, and non-UTF-8 files", async () => {
    const outside = sandbox();
    try {
      writeFileSync(join(outside.root, "secret.py"), "leaked = True\n");
      const abs = outside.root.replace(/\\/g, "/");
      for (const p of [`${abs}/secret.py`, `../${outside.root.split(/[\\/]/).pop()}/secret.py`]) {
        const r = await go(`%load ${p}`);
        expect(r.result.error?.message).toContain("inside the workspace");
      }
      expect((await go("'leaked' in globals()")).displays[0]?.data).toBe("False");
      try {
        symlinkSync(outside.root, join(sb.root, "link"), "junction");
        const viaLink = await go("%load link/secret.py");
        expect(viaLink.result.error?.message).toContain("inside the workspace");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      }
    } finally {
      await outside.cleanup();
    }
    writeFileSync(join(sb.root, "latin.py"), Buffer.from([0x78, 0x20, 0x3d, 0x20, 0x27, 0xe9, 0x27, 0x0a]));
    expect((await go("%load latin.py")).result.error?.message).toContain("UTF-8");
  }, T);

  it("%run runs a script with arguments in its own namespace and imports its names", async () => {
    writeFileSync(join(sb.root, "script.py"), "import sys\nresult = ' '.join(sys.argv[1:])\nname = __name__\n");
    await go("%run script.py one 'two words'");
    expect(text(await go("(result, name)"))).toBe("('one two words', '__main__')");
  }, T);

  it("raises an accurate error for unknown or unsupported magics", async () => {
    const a = await go("%frobnicate 1");
    expect(a.result.error?.name).toBe("MagicError");
    expect(a.result.error?.message).toMatch(/unknown magic %frobnicate; supported: .*%pip/);
    expect((await go("%%writefile x.txt\nhi")).result.error?.message).toMatch(/unknown cell magic %%writefile/);
    expect((await go("%pip config set global.index-url http://evil")).result.error?.message).toMatch(/not supported/);
    // A modulo operator at the start of a continuation line is not a magic.
    expect(text(await go("(10\n % 4)"))).toBe("2");
  }, T);
});

describe("python kernel: %pip", () => {
  let sb: Sandbox;
  let wheels: string;
  beforeAll(() => {
    sb = sandbox();
    wheels = join(sb.root, "wheels dir");
    mkdirSync(wheels);
    writeWheel(wheels, "cmtestpkg", "1.0.0", "VALUE = 'managed'\n");
    writeWheel(wheels, "cmtestpkg2", "2.0.0", "VALUE = 2\n");
  });
  afterAll(() => sb.cleanup(), T);

  it("installs into the managed per-kernel folder only, offline, streaming status frames", async () => {
    const k = await sb.start();
    const folder = wheels.replace(/\\/g, "/");
    const r = await run(k, `%pip install --no-index --find-links "${folder}" cmtestpkg`, { cwd: sb.root });
    expect(r.result.state).toBe("completed");
    expect(r.statuses.some((s) => s.op === "pip" && /Successfully installed cmtestpkg/.test(s.message ?? ""))).toBe(true);
    expect((await run(k, "import cmtestpkg\ncmtestpkg.VALUE", { cwd: sb.root })).displays).toEqual([{ type: "text", data: "'managed'" }]);
    expect(existsSync(join(sb.dir, "site", "cmtestpkg", "__init__.py"))).toBe(true);
    const listed = await run(k, "%pip list", { cwd: sb.root });
    expect(listed.statuses.map((s) => s.message).join("\n")).toContain("cmtestpkg");
    // The interpreter's own environment never saw it.
    const base = await sb.backend.resolve(sb.root);
    expect(base.ok).toBe(true);
    if (base.ok) expect(() => execFileSync(base.interpreter.executable, ["-c", "import cmtestpkg"], { stdio: "ignore" })).toThrow();
    // A child Python started by a cell sees the managed folder too.
    const child = await run(k, "import subprocess, sys\nsubprocess.run([sys.executable, '-c', 'import cmtestpkg; print(cmtestpkg.VALUE)'])", { cwd: sb.root });
    expect(child.stdout).toContain("managed");
  }, T);

  it("refuses --user, --target, --prefix and friends, and project mode on a shared interpreter", async () => {
    const k = await sb.start();
    for (const bad of ["--user", "--target x", "-t x", "--prefix x", "--root x", "--break-system-packages", "--target=x"]) {
      const r = await run(k, `%pip install ${bad} cmtestpkg`, { cwd: sb.root });
      expect(r.result.error?.name, bad).toBe("MagicError");
      expect(r.result.error?.message, bad).toMatch(/refuses/);
    }
    const base = await sb.backend.resolve(sb.root);
    if (base.ok && !base.interpreter.venv) {
      const p = await run(k, `%pip --env project install --no-index cmtestpkg`, { cwd: sb.root });
      expect(p.result.error?.message).toMatch(/never modified|virtual environment/);
    }
    expect((await run(k, "%pip uninstall -y cmtestpkg", { cwd: sb.root })).result.error?.message).toMatch(/--env project/);
    expect((await run(k, "%pip install --env nowhere x", { cwd: sb.root })).result.error?.message).toMatch(/--env takes/);
  }, T);

  it("reports a failed install with the pip output, and installs nothing", async () => {
    const k = await sb.start();
    const r = await run(k, `%pip install --no-index --find-links "${wheels.replace(/\\/g, "/")}" does-not-exist-pkg`, { cwd: sb.root });
    expect(r.result.state).toBe("failed");
    expect(r.result.error?.message).toMatch(/pip install failed with exit status/);
  }, T);
});
