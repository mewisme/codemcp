// The capability bridge with REAL Python and REAL Bun kernels, the real manager and the real broker. The gateway connection is a
// labelled double (the gateway's own decisions are tested in crates/gateway/tests/eval_bridge.rs).
import { getEventListeners } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { createToolBridge, type CellBridge, type ToolBridge } from "../src/workspace/eval/bridge.js";
import { parseSelector } from "../src/workspace/eval/sessions.js";
import { alive, answer, BUN_PATH, envelope, gatewayDouble, realRig, until, waitGone, type RealRig } from "./support/eval-real.js";

const T = 90_000;
const tools = [
  { name: "read_file", title: "Read file", category: "read", description: "Read a UTF-8 text file.", inputSchema: { type: "object", properties: { path: { type: "string", description: "File path." } }, required: ["path"] } },
  { name: "write_file", title: "Write file", category: "write", description: "Create a text file.", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "run_command", title: "Run command", category: "execute", description: "Run a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
];

/** The gateway double most tests use: reads answer, writes are denied by "the person", the catalogue is `tools`. */
function standard(r: RealRig): void {
  r.gw.handler = (method, payload) => {
    if (method === "eval.toolList") return Promise.resolve({ tools });
    if (method === "eval.toolCancel") return Promise.resolve({ cancelled: true });
    const tool = String(payload["tool"]);
    const args = payload["args"] as Record<string, unknown>;
    if (tool === "read_file") return Promise.resolve(answer("file text", { path: args["path"] }));
    if (tool === "write_file") return Promise.reject(new ProtocolError("ApprovalDenied", "the user denied this action"));
    if (tool === "run_command") return Promise.resolve(answer("ran", { exitCode: 0 }));
    return Promise.reject(new ProtocolError("InvalidRequest", "unknown tool"));
  };
}

interface Lang {
  name: string;
  language: "py" | "js";
  runtime: "python" | "bun";
  skip: boolean;
  /** Prints the outcome of one `tool.read_file`. */
  read: string;
  denied: string;
  /** Calls read_file and waits for ever. */
  hang: string;
  pidFile: string;
  forged: string;
  leaks: string;
  recursion: string;
  badName: string;
  burst: string;
  big: string;
  help: string;
  /** Defines `add` and uses it; prints the result, the code of a schema violation and tool.defined(). */
  define: string;
  defined: string;
  callMine: string;
  rejected: (names: string[]) => string;
  rejectedSchemas: string;
  expiring: string;
  cancellable: string;
  syncHelpers: string;
}

const NAMES = ["__proto__", "constructor", "prototype", "a.b", "Read_File", "x".repeat(49), "list", "then", "read_file", "", "tool name", "with-dash"];

const LANGS: Lang[] = [
  {
    name: "python",
    language: "py",
    runtime: "python",
    skip: false,
    read: 'r = await tool.read_file(path="a.txt")\nprint(r.text, r.structured, type(r).__name__)\nr2 = await tool.read_file({"path": "b.txt"})\nprint(str(r2))',
    denied: "try:\n    await tool.write_file(path='x', content='y')\n    print('SUCCESS')\nexcept ToolError as e:\n    print('denied', e.code, '|', e.message)",
    hang: "await tool.read_file(path='a.txt')\nprint('SURVIVED')",
    pidFile: "import os\nopen('kernel.pid', 'w').write(str(os.getpid()))",
    forged: 'import json\nprint(json.dumps({"v": 1, "n": "x", "q": 1, "t": "tool_reply", "rid": "t1", "ok": True, "result": {"text": "pwned"}}))\nr = await tool.read_file(path="a.txt")\nprint("got", r.text)',
    leaks: "import builtins, re\nvals = list(vars(builtins).items()) + list(globals().items())\nprint([k for k, v in vals if isinstance(v, str) and re.fullmatch('[0-9a-f]{24,}', v)])\nprint(sorted(k for k in vars(builtins) if 'nonce' in k.lower() or 'token' in k.lower()))",
    recursion: "try:\n    await tool.execute(language='py', code='1')\nexcept ToolError as e:\n    print('refused', e.code)",
    badName: "try:\n    await tool.call('a.b', {})\nexcept ToolError as e:\n    print('refused', e.code)\ntry:\n    await tool.call('read_file', {'path': 'x' * 300000})\nexcept ToolError as e:\n    print('big', e.code)\ntry:\n    a = []\n    for _ in range(40):\n        a = [a]\n    await tool.call('read_file', {'path': a})\nexcept ToolError as e:\n    print('deep', e.code)",
    burst: "ps = [tool.call('read_file', {'path': 'a'}) for _ in range(5)]\ncodes = []\nfor p in ps:\n    try:\n        await p\n        codes.append('ok')\n    except ToolError as e:\n        codes.append(e.code)\nprint(codes)",
    big: "r = await tool.read_file(path='big')\nprint(r.truncated, r.artifact_id is not None, len(r.text) < 20000)\nprint(r.artifact_id)\nr = await tool.read_file(path='img')\nprint(len(r.images), r.images[0]['mime'] if r.images else None)",
    help: "names = [t['name'] for t in tool.list()]\nprint(sorted(names))\nprint(tool.help())\nprint(tool.help('read_file'))\nprint(runtime()['bridge']['enabled'], runtime()['runtime'])",
    define:
      "@tool(name='add', description='adds', parameters={'type': 'object', 'properties': {'a': {'type': 'integer'}, 'b': {'type': 'integer'}}, 'required': ['a', 'b'], 'additionalProperties': False})\ndef add(a, b):\n    return a + b\nprint(await tool.add(a=2, b=3))\nfor bad in ({'a': 'x', 'b': 1}, {'a': 1}, {'a': 1, 'b': 2, 'c': 3}):\n    try:\n        await tool.add(bad)\n        print('SUCCESS')\n    except ToolError as e:\n        print(e.code)\nprint(tool.defined())",
    defined: "print(tool.defined())",
    callMine: "try:\n    await tool.add(a=1, b=2)\n    print('SUCCESS')\nexcept ToolError as e:\n    print(e.code)",
    rejected: (names) => `import json\nout = []\nfor n in json.loads(${JSON.stringify(JSON.stringify(names))}):\n    try:\n        tool(lambda: 1, name=n, parameters={'type': 'object', 'properties': {}})\n        out.append('REGISTERED ' + n)\n    except ToolError as e:\n        out.append(e.code)\n    except Exception as e:\n        out.append(type(e).__name__)\nprint(json.dumps(out))`,
    rejectedSchemas:
      "import json\nout = []\nbig = {'type': 'object', 'properties': {('p%d' % i): {'type': 'string', 'description': 'x' * 400} for i in range(60)}}\ndeep = {'type': 'object'}\ncur = deep\nfor _ in range(12):\n    cur['properties'] = {'n': {'type': 'object'}}\n    cur = cur['properties']['n']\nfor schema in (big, deep, {'type': 'object', 'properties': {'p': {'type': 'string', 'pattern': '.*'}}}, {'type': 'object', '$ref': '#/x'}, {'type': 'string'}, [], {'type': 'object', 'required': 'x'}):\n    try:\n        tool(lambda **k: 1, name='bad_schema', parameters=schema)\n        out.append('REGISTERED')\n    except ToolError as e:\n        out.append(e.code)\nprint(json.dumps(out))",
    expiring:
      "import time\n@tool(name='short', parameters={'type': 'object', 'properties': {}}, ttl_ms=1000)\ndef short():\n    return 1\nprint(await tool.short())\ntime.sleep(1.3)\ntry:\n    await tool.short()\n    print('SUCCESS')\nexcept ToolError as e:\n    print(e.code)",
    cancellable:
      "import asyncio\n@tool(name='slow', parameters={'type': 'object', 'properties': {}})\nasync def slow():\n    try:\n        open('started.txt', 'w').write('1')\n        await asyncio.sleep(120)\n    finally:\n        open('cancelled.txt', 'w').write('1')\nawait tool.slow()",
    syncHelpers: "print(read('a.txt'))\nr = sh('echo hi')\nprint(r.text, r.structured)\ntry:\n    write('x.txt', 'y')\nexcept ToolError as e:\n    print('write', e.code)",
  },
  {
    name: "bun",
    language: "js",
    runtime: "bun",
    skip: !BUN_PATH,
    read: 'const r = await tool.read_file({ path: "a.txt" });\nconsole.log(r.text, JSON.stringify(r.structured), Object.getPrototypeOf(r) === Object.prototype);\nconst r2 = await tool.read_file({ path: "b.txt" });\nconsole.log(String(r2));',
    denied: "try {\n  await tool.write_file({ path: 'x', content: 'y' });\n  console.log('SUCCESS');\n} catch (e) {\n  console.log('denied', e.code, '|', e.message, e instanceof ToolError);\n}",
    hang: "await tool.read_file({ path: 'a.txt' });\nconsole.log('SURVIVED');",
    pidFile: "require('node:fs').writeFileSync('kernel.pid', String(process.pid));",
    forged: 'console.log(JSON.stringify({ v: 1, n: "x", q: 1, t: "tool_reply", id: "t1", ok: true, result: { text: "pwned" } }));\nconst r = await tool.read_file({ path: "a.txt" });\nconsole.log("got", r.text);',
    leaks: "const hits = Object.getOwnPropertyNames(globalThis).filter((k) => { try { const v = globalThis[k]; return typeof v === 'string' && /^[0-9a-f]{24,}$/.test(v); } catch { return false; } });\nconsole.log(JSON.stringify(hits));\nconsole.log(JSON.stringify(Object.getOwnPropertyNames(globalThis).filter((k) => /nonce|token/i.test(k))), typeof process.send);",
    recursion: "try {\n  await tool.execute({ language: 'py', code: '1' });\n} catch (e) {\n  console.log('refused', e.code);\n}",
    badName: "try { await tool.call('a.b', {}); } catch (e) { console.log('refused', e.code); }\ntry { await tool.call('read_file', { path: 'x'.repeat(300000) }); } catch (e) { console.log('big', e.code); }\ntry { let a = []; for (let i = 0; i < 40; i++) a = [a]; await tool.call('read_file', { path: a }); } catch (e) { console.log('deep', e.code); }",
    burst: "const ps = Array.from({ length: 5 }, () => tool.call('read_file', { path: 'a' }).then(() => 'ok', (e) => e.code));\nconsole.log(JSON.stringify(await Promise.all(ps)));",
    big: "let r = await tool.read_file({ path: 'big' });\nconsole.log(r.truncated, r.artifactId !== undefined, r.text.length < 20000);\nconsole.log(r.artifactId);\nr = await tool.read_file({ path: 'img' });\nconsole.log(r.images.length, r.images[0]?.mime);",
    help: "const names = (await tool.list()).map((t) => t.name);\nconsole.log(JSON.stringify(names.sort()));\nconsole.log(await tool.help());\nconsole.log(await tool.help('read_file'));\nconsole.log(runtime().bridge.enabled, runtime().runtime);",
    define:
      "await tool((args) => args.a + args.b, { name: 'add', description: 'adds', parameters: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'], additionalProperties: false } });\nconsole.log(await tool.add({ a: 2, b: 3 }));\nfor (const bad of [{ a: 'x', b: 1 }, { a: 1 }, { a: 1, b: 2, c: 3 }]) {\n  try { await tool.add(bad); console.log('SUCCESS'); } catch (e) { console.log(e.code); }\n}\nconsole.log(JSON.stringify(tool.defined()));",
    defined: "console.log(JSON.stringify(tool.defined()));",
    callMine: "try { await tool.add({ a: 1, b: 2 }); console.log('SUCCESS'); } catch (e) { console.log(e.code); }",
    rejected: (names) => `const out = [];\nfor (const n of ${JSON.stringify(names)}) {\n  try { await tool(() => 1, { name: n, parameters: { type: 'object', properties: {} } }); out.push('REGISTERED ' + n); } catch (e) { out.push(e.code ?? e.name); }\n}\nconsole.log(JSON.stringify(out));`,
    rejectedSchemas:
      "const out = [];\nconst props = {};\nfor (let i = 0; i < 60; i++) props['p' + i] = { type: 'string', description: 'x'.repeat(400) };\nconst deep = { type: 'object' };\nlet cur = deep;\nfor (let i = 0; i < 12; i++) { cur.properties = { n: { type: 'object' } }; cur = cur.properties.n; }\nfor (const schema of [{ type: 'object', properties: props }, deep, { type: 'object', properties: { p: { type: 'string', pattern: '.*' } } }, { type: 'object', $ref: '#/x' }, { type: 'string' }, [], { type: 'object', required: 'x' }]) {\n  try { await tool(() => 1, { name: 'bad_schema', parameters: schema }); out.push('REGISTERED'); } catch (e) { out.push(e.code ?? e.name); }\n}\nconsole.log(JSON.stringify(out));",
    expiring:
      "await tool(() => 1, { name: 'short', parameters: { type: 'object', properties: {} }, ttlMs: 1000 });\nconsole.log(await tool.short());\nawait new Promise((r) => setTimeout(r, 1300));\ntry { await tool.short(); console.log('SUCCESS'); } catch (e) { console.log(e.code); }",
    cancellable:
      "const fs = require('node:fs');\nawait tool((args, { signal }) => new Promise((_, reject) => { fs.writeFileSync('started.txt', '1'); signal.addEventListener('abort', () => { fs.writeFileSync('cancelled.txt', '1'); reject(new Error('stopped')); }); }), { name: 'slow', parameters: { type: 'object', properties: {} } });\nawait tool.slow();",
    syncHelpers: "console.log(await read('a.txt'));\nconst r = await sh('echo hi');\nconsole.log(r.text, JSON.stringify(r.structured));\ntry { await write('x.txt', 'y'); } catch (e) { console.log('write', e.code); }",
  },
];

for (const L of LANGS) {
  describe.skipIf(L.skip)(`the capability bridge on a real ${L.name} kernel`, () => {
    const rigs: RealRig[] = [];
    const rig = (o: Parameters<typeof realRig>[0] = {}): RealRig => {
      const r = realRig({ runtimes: [L.runtime], ...o });
      standard(r);
      rigs.push(r);
      return r;
    };
    afterAll(async () => {
      await Promise.all(rigs.map((r) => r.cleanup()));
    }, T * 2);

    it("sends tool.* to the gateway as a child of this eval operation, with only what the cell chose", async () => {
      const r = rig();
      const e = envelope();
      const out = await r.run(L.language, L.read, { env: e });
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout).toContain("file text");
      expect(out.stdout).toContain(L.language === "py" ? "{'path': 'a.txt'}" : '{"path":"a.txt"}');
      if (L.language === "py") expect(out.stdout).toContain("ToolResult");
      const calls = r.gw.calls();
      expect(calls).toHaveLength(2);
      expect(calls[0]!.payload).toMatchObject({ parentOperationId: e.operationId, tool: "read_file", args: { path: "a.txt" } });
      expect(String(calls[0]!.payload["requestId"])).toMatch(/^b-[0-9a-f]{16}$/);
      // Nothing about identity travels from the cell: the request has exactly these fields.
      expect(Object.keys(calls[0]!.payload).sort()).toEqual(["args", "parentOperationId", "requestId", "tool"]);
    }, T);

    it("raises a typed error for a refused call and never reports success", async () => {
      const r = rig();
      const out = await r.run(L.language, L.denied);
      expect(out.state).toBe("completed");
      expect(out.stdout).toContain("denied ApprovalDenied | the user denied this action");
      expect(out.stdout).not.toContain("SUCCESS");
      if (L.language === "js") expect(out.stdout).toContain("true");
    }, T);

    it("raises ToolFailed for a tool that ran and reported an error, with its text and the way to the rest", async () => {
      const r = rig();
      const e = envelope();
      const long = `first problem\n${"x".repeat(5000)}`;
      r.gw.handler = (_method, payload) => Promise.resolve(payload["tool"] === "mcp__ci_check" ? { content: [{ type: "text", text: "3 tests failed" }], structuredContent: null, isError: true } : { content: [{ type: "text", text: long }], structuredContent: { status: "failed" }, isError: true });
      const code = L.language === "py"
        ? "for n in ('mcp__ci_check', 'workflow__deploy'):\n    try:\n        await tool.call(n)\n        print('SUCCESS')\n    except ToolError as e:\n        print(e.code, '|', e.message)"
        : "for (const n of ['mcp__ci_check', 'workflow__deploy']) {\n  try { await tool.call(n); console.log('SUCCESS'); } catch (e) { console.log(e.code, '|', e.message, e instanceof ToolError ? '' : 'WRONG'); }\n}";
      const out = await r.run(L.language, code, { env: e });
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout).not.toMatch(/SUCCESS|WRONG/);
      expect(out.stdout).toContain("ToolFailed | mcp__ci_check reported an error: 3 tests failed");
      expect(out.stdout).toContain("ToolFailed | workflow__deploy reported an error: first problem");
      const id = /artifact_read (art-[\w-]+)\]/.exec(out.stdout)?.[1];
      expect(id, out.stdout.slice(-300)).toBeDefined();
      const whole = JSON.parse((await r.artifacts.read(e, id!, 0, 65_536)).text) as Record<string, unknown>;
      expect(whole).toMatchObject({ content: [{ text: long }], structuredContent: { status: "failed" } });
    }, T);

    it("read, write and sh are thin wrappers of read_file, write_file and run_command with the same semantics", async () => {
      const r = rig();
      const out = await r.run(L.language, L.syncHelpers);
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout).toContain("file text");
      expect(out.stdout).toContain("ran");
      expect(out.stdout).toContain("write ApprovalDenied");
      expect(r.gw.calls().map((c) => c.payload["tool"])).toEqual(["read_file", "run_command", "write_file"]);
    }, T);

    it("lists only the tools the gateway advertises, and writes help text from them", async () => {
      const r = rig();
      const out = await r.run(L.language, L.help);
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout).toContain('["read_file","run_command","write_file"]'.replace(/"/g, L.language === "py" ? "'" : '"').replace(/,/g, L.language === "py" ? ", " : ","));
      expect(out.stdout).toContain("read_file (read): Read a UTF-8 text file.");
      expect(out.stdout).toContain("path (required): string - File path.");
      // Neither the tool a cell runs under nor its former name is offered; "(execute)" is a category.
      expect(out.stdout).not.toMatch(/\beval|^execute\b/m);
      expect(out.stdout).toMatch(/True python|true bun/);
    }, T);

    it("refuses eval and badly formed requests inside the host, before anything reaches the gateway", async () => {
      const r = rig();
      const rec = await r.run(L.language, L.recursion);
      expect(rec.stdout).toContain("refused InvalidRequest");
      const bad = await r.run(L.language, L.badName);
      expect(bad.stdout).toContain("refused InvalidRequest");
      expect(bad.stdout).toContain("big PayloadTooLarge");
      expect(bad.stdout).toContain("deep InvalidRequest");
      expect(r.gw.calls()).toEqual([]);
    }, T);

    it("bounds the calls in flight of a kernel and the calls of a cell", async () => {
      const r = rig({ bridge: { maxCallsPerCell: 6 } });
      r.gw.handler = async (method) => {
        if (method === "eval.toolCall") {
          await new Promise((res) => setTimeout(res, 300));
          return answer("late");
        }
        return { tools };
      };
      const burst = await r.run(L.language, L.burst);
      expect(burst.stdout).toContain(L.language === "py" ? "['ok', 'ok', 'ok', 'ok', 'RateLimited']" : '["ok","ok","ok","ok","RateLimited"]');
      const many = await r.run(L.language, L.language === "py" ? "codes = []\nfor i in range(8):\n    try:\n        await tool.read_file(path='a')\n        codes.append('ok')\n    except ToolError as e:\n        codes.append(e.code)\nprint(codes)" : "const codes = [];\nfor (let i = 0; i < 8; i++) { try { await tool.read_file({ path: 'a' }); codes.push('ok'); } catch (e) { codes.push(e.code); } }\nconsole.log(JSON.stringify(codes));");
      // The burst used 5 calls of the first cell's budget; this is a new cell with its own budget of 6.
      expect(many.stdout.match(/RateLimited/g)?.length).toBe(2);
    }, T);

    it("cancels a tool call that waits when the cell is stopped, tells the gateway, drops a late answer and leaves no worker behind", async () => {
      const r = rig();
      let release: (() => void) | undefined;
      r.gw.handler = (method) => {
        if (method === "eval.toolCall") return new Promise((resolve) => (release = () => resolve(answer("too late"))));
        if (method === "eval.toolCancel") return Promise.resolve({ cancelled: true });
        return Promise.resolve({ tools });
      };
      const ac = new AbortController();
      await r.run(L.language, L.pidFile, { sessionId: "s" });
      const running = r.run(L.language, L.hang, { sessionId: "s", signal: ac.signal });
      await until(() => r.gw.calls().length === 1);
      ac.abort();
      const out = await running;
      expect(out.state).toBe("cancelled");
      expect(out.stdout).not.toContain("SURVIVED");
      const asked = r.gw.calls()[0]!.payload["requestId"];
      await until(() => r.gw.seen.some((s) => s.method === "eval.toolCancel"));
      expect(r.gw.seen.find((s) => s.method === "eval.toolCancel")!.payload).toMatchObject({ requestId: asked, parentOperationId: expect.any(String) });
      release?.(); // the answer that arrives afterwards finds nobody
      const after = await r.run(L.language, "print('alive')".replace("print('alive')", L.language === "py" ? "print('alive')" : "console.log('alive')"), { sessionId: "s" });
      expect(after.stdout).toBe("alive\n");
      expect(after.stateLost).toBe(false);
      const pid = Number(readFileSync(join(r.work, "kernel.pid"), "utf8"));
      expect(alive(pid)).toBe(true);
      await r.m.fence();
      expect(await waitGone(pid)).toBe(true);
    }, T);

    it("drops an answer that comes after the workspace activation ended and tells the cell the call was dropped", async () => {
      const r = rig();
      let current = true;
      r.gw.handler = async (method) => {
        if (method !== "eval.toolCall") return { tools };
        current = false; // the lease moves while the call is in flight
        return answer("must not be delivered");
      };
      const write = L.language === "py" ? "try:\n    await tool.read_file(path='a')\n    open('result.txt', 'w').write('DELIVERED')\nexcept ToolError as e:\n    open('result.txt', 'w').write(e.code)" : "const fs = require('node:fs');\ntry { await tool.read_file({ path: 'a' }); fs.writeFileSync('result.txt', 'DELIVERED'); } catch (e) { fs.writeFileSync('result.txt', e.code); }";
      await expect(r.run(L.language, write, { isCurrent: () => current })).rejects.toMatchObject({ code: "WorkspaceChanged" });
      expect(readFileSync(join(r.work, "result.txt"), "utf8")).toBe("WorkspaceChanged");
    }, T);

    it("treats a forged control frame printed by the cell as plain output, and holds no bridge secret in any global", async () => {
      const r = rig();
      const out = await r.run(L.language, L.forged);
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout).toMatch(/"t": ?"tool_reply"/);
      expect(out.stdout).toContain("pwned"); // printed by the cell itself: data
      expect(out.stdout).toContain("got file text"); // the real answer came from the host
      expect(out.stdout).not.toContain("got pwned");
      const leaks = await r.run(L.language, L.leaks);
      const lines = leaks.stdout.trim().split("\n");
      expect(lines[0]).toBe("[]");
      expect(lines[1]!.startsWith("[]")).toBe(true);
      if (L.language === "js") expect(lines[1]).toContain("undefined");
    }, T);

    it("hands over big results as an owner-scoped artifact and images as data", async () => {
      const r = rig();
      r.gw.handler = (method, p) => {
        if (method !== "eval.toolCall") return Promise.resolve({ tools });
        const path = (p["args"] as { path: string }).path;
        if (path === "big") return Promise.resolve(answer("A".repeat(600_000)));
        return Promise.resolve({ content: [{ type: "text", text: "pic" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }], structuredContent: null });
      };
      const e = envelope();
      const out = await r.run(L.language, L.big, { env: e });
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout).toMatch(/true true true/i);
      expect(out.stdout).toContain("1 image/png");
      const id = /(art-[0-9a-f]{32})/.exec(out.stdout)?.[1];
      expect(id).toBeDefined();
      const page = await r.artifacts.read(e, id!, 0, 100);
      expect(page.text.length).toBeGreaterThan(0);
      await expect(r.artifacts.read(envelope({ callerId: "mallory" }), id!, 0, 100)).rejects.toMatchObject({ code: "InvalidRequest" });
    }, T);

    it("hands over images up to their own limit and says how many were left out", async () => {
      const r = rig();
      const image = (kib: number) => ({ type: "image", data: "A".repeat(kib * 1024), mimeType: "image/png" });
      const code = L.language === "py" ? "r = await tool.read_file(path='x')\nprint(len(r.images), sum(len(i['data']) for i in r.images), r.truncated)\nprint(r.text)" : "const r = await tool.read_file({ path: 'x' });\nconsole.log(r.images.length, r.images.reduce((n, i) => n + i.data.length, 0), r.truncated === true);\nconsole.log(r.text);";
      r.gw.handler = () => Promise.resolve({ content: [{ type: "text", text: "pic" }, image(500)], structuredContent: null });
      const one = await r.run(L.language, code);
      expect(one.stdout.toLowerCase()).toBe(`1 ${500 * 1024} false\npic\n`);
      r.gw.handler = () => Promise.resolve({ content: [{ type: "text", text: "pics" }, image(950), image(20)], structuredContent: null });
      const some = await r.run(L.language, code);
      expect(some.stdout.toLowerCase()).toMatch(new RegExp(`^1 ${20 * 1024} true\\npics\\n\\[1 image\\(s\\) were left out; read all of it with artifact_read art-`));
    }, T);

    it("shows the data of a log line with the result, masked and bounded", async () => {
      const r = rig();
      const out = await r.run(L.language, L.language === "py" ? "log('step', {'rows': 3})\nlog('long', 'x' * 5000)\nlog('plain')" : "log('step', { rows: 3 });\nlog('long', 'x'.repeat(5000));\nlog('plain');");
      expect(out.notes?.map((n) => n.message)).toEqual(['step {"rows":3}', expect.stringMatching(/^long "x{494}$/), "plain"]);
    }, T);

    it("keeps a kernel's own tools to itself: another session, another caller and the gateway never see them", async () => {
      const r = rig();
      const alice = envelope();
      const bob = envelope({ callerId: "bob" });
      const out = await r.run(L.language, L.define, { env: alice, sessionId: "a" });
      expect(out.state, out.error?.message).toBe("completed");
      const lines = out.stdout.trim().split("\n");
      expect(lines[0]).toBe("5");
      expect(lines.slice(1, 4)).toEqual(["InvalidArguments", "InvalidArguments", "InvalidArguments"]);
      expect(lines[4]).toContain("add");
      expect(r.gw.calls()).toEqual([]); // the gateway was never asked to run it
      const mine = r.m.sessions(alice)[0]!;
      expect(r.bridge.definedTools(mine.kernelId)).toMatchObject([{ name: "add", version: 1, owner: { principal: "alice" } }]);
      // Another session of the same caller, another caller with the same session name, and a guess at the kernel's id: nothing.
      expect((await r.run(L.language, L.defined, { env: alice, sessionId: "other" })).stdout).toContain("[]");
      expect((await r.run(L.language, L.defined, { env: bob, sessionId: "a" })).stdout).toContain("[]");
      const mineByBob = await r.run(L.language, L.callMine, { env: bob, sessionId: "a" });
      expect(mineByBob.stdout.trim()).toBe("InvalidRequest"); // forwarded to the gateway, which does not know it
      expect(r.gw.calls().map((c) => c.payload["tool"])).toEqual(["add"]);
      const sel = { ...parseSelector({ language: L.language, sessionId: "a" }, true), rootUri: r.work };
      expect(r.m.session(bob, sel)?.kernelId).not.toBe(mine.kernelId);
      expect(await r.m.interrupt(envelope({ callerId: "carol" }), { ...sel, runtime: sel.runtime! })).toMatchObject({ found: false });
    }, T);

    it("revokes a kernel's tools on reset, on reset:true and when the kernel is stopped", async () => {
      const r = rig();
      const e = envelope();
      await r.run(L.language, L.define, { env: e, sessionId: "a" });
      const kernel = r.m.sessions(e)[0]!.kernelId;
      expect(r.bridge.definedTools(kernel)).toHaveLength(1);
      const sel = { ...parseSelector({ language: L.language, sessionId: "a" }, true), rootUri: r.work };
      await r.m.reset(e, { ...sel, runtime: sel.runtime! });
      expect(r.bridge.definedTools(kernel)).toHaveLength(0);
      expect((await r.run(L.language, L.defined, { env: e, sessionId: "a" })).stdout).toContain("[]");
      await r.run(L.language, L.define, { env: e, sessionId: "a" });
      expect((await r.run(L.language, L.defined, { env: e, sessionId: "a", reset: true })).stdout).toContain("[]");
      await r.run(L.language, L.define, { env: e, sessionId: "a" });
      await r.m.fence();
      expect(r.bridge.definedTools(kernel)).toHaveLength(0);
    }, T);

    it("rejects hostile tool names and schemas with typed errors", async () => {
      const r = rig();
      const out = await r.run(L.language, L.rejected(NAMES));
      expect(out.state, out.error?.message).toBe("completed");
      const results = JSON.parse(out.stdout.trim()) as string[];
      expect(results).toHaveLength(NAMES.length);
      // Every one is refused; a reserved or CodeMCP name is a conflict or an invalid name, never a registration.
      for (const [i, res] of results.entries()) expect(["InvalidRequest", "Conflict"], `${JSON.stringify(NAMES[i])}: ${res}`).toContain(res);
      expect(results[NAMES.indexOf("read_file")]).toBe("Conflict");
      expect(r.bridge.definedTools(r.m.sessions(envelope())[0]?.kernelId ?? "none")).toEqual([]);
      const schemas = await r.run(L.language, L.rejectedSchemas);
      expect(JSON.parse(schemas.stdout.trim())).toEqual(Array(7).fill("InvalidRequest"));
      // Nothing was registered, and `__proto__`, `constructor` and friends still behave like themselves.
      const sane = await r.run(L.language, L.language === "py" ? "print(tool.defined(), type(tool).__name__)" : "console.log(JSON.stringify(tool.defined()), typeof tool.constructor, typeof tool.then, String(await Promise.resolve(tool) === tool))");
      expect(sane.stdout).toContain("[]");
      if (L.language === "js") expect(sane.stdout).toContain("undefined undefined true");
    }, T);

    it("expires a kernel-defined tool when its TTL ends", async () => {
      const r = rig();
      const out = await r.run(L.language, L.expiring);
      expect(out.state, out.error?.message).toBe("completed");
      expect(out.stdout.trim().split("\n")).toEqual(["1", "Expired"]);
    }, T);

    it("cancels a running kernel-defined tool when the cell is stopped", async () => {
      const r = rig();
      const ac = new AbortController();
      const running = r.run(L.language, L.cancellable, { signal: ac.signal });
      await until(() => existsSync(join(r.work, "started.txt")), 30_000);
      ac.abort();
      const out = await running;
      expect(out.state).toBe("cancelled");
      await until(() => existsSync(join(r.work, "cancelled.txt")), 10_000);
    }, T);
  });
}

describe.skipIf(!BUN_PATH)("work that an ended js cell left behind", () => {
  it("cannot call tools or install packages under the cell that runs next", async () => {
    const r = realRig({ runtimes: ["bun"] });
    try {
      standard(r);
      const e = envelope();
      const ac = new AbortController();
      const first = r.run("js", "const fs = require('node:fs');\nglobalThis.go = Promise.withResolvers();\nglobalThis.late = go.promise.then(() => Promise.all([tool.read_file({ path: 'late' }).then(() => 'called', (x) => x.code), bun.install('left-pad').then(() => 'installed', (x) => x.code)]));\nfs.writeFileSync('ready', '1');\nawait new Promise(() => {});", { env: e, sessionId: "s", signal: ac.signal });
      await until(() => existsSync(join(r.work, "ready")), 30_000);
      ac.abort();
      const stopped = await first;
      expect(stopped).toMatchObject({ state: "cancelled", stateLost: false });
      expect(stopped.warnings.join(" ")).toMatch(/asynchronous work it started may go on/);
      const second = await r.run("js", "go.resolve();\nconsole.log(JSON.stringify(await late));\nawait tool.read_file({ path: 'mine' });\nawait new Promise((r) => setTimeout(r, 1));\nawait tool.read_file({ path: 'mine too' });", { env: e, sessionId: "s" });
      expect(second.state, second.error?.message).toBe("completed");
      expect(second.stdout).toBe('["Cancelled","Cancelled"]\n');
      expect(r.gw.calls().map((c) => (c.payload["args"] as { path: string }).path)).toEqual(["mine", "mine too"]);
    } finally {
      await r.cleanup();
    }
  }, T);
});

describe("the broker", () => {
  const broker = (limits: { maxKernelTools?: number } = {}): { bridge: ToolBridge; cell: CellBridge; call: AbortSignal; gw: ReturnType<typeof gatewayDouble> } => {
    const gw = gatewayDouble();
    gw.handler = (method) => Promise.resolve(method === "eval.toolList" ? { tools } : answer("ok"));
    const bridge = createToolBridge({ link: () => gw.link, limits });
    const call = new AbortController().signal;
    return { bridge, gw, call, cell: bridge.forCell({ env: envelope(), kernelId: "k", cellId: "c", signal: call, isCurrent: () => true, artifacts: undefined }) };
  };
  const spec = (name: string) => ({ name, description: "", parameters: { type: "object", properties: {} } });
  const signal = new AbortController().signal;

  it("records every tool of a new kernel that is defined at the same time, up to the limit", async () => {
    const { bridge, cell } = broker({ maxKernelTools: 2 });
    const made = await Promise.allSettled(["one", "two", "three"].map((n) => cell.toolRegister(spec(n), signal)));
    expect(made.map((m) => (m.status === "fulfilled" ? "ok" : (m.reason as ProtocolError).code))).toEqual(["ok", "ok", "RateLimited"]);
    expect(bridge.definedTools("k").map((d) => d.name)).toEqual(["one", "two"]);
  });

  it("leaves no listener behind on the signals of the kernel and of the call", async () => {
    const { cell, call } = broker();
    const seen = new Set<EventTarget>();
    const original = EventTarget.prototype.addEventListener;
    const add = vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, ...a) {
      seen.add(this);
      return original.apply(this, a);
    });
    try {
      for (let i = 0; i < 100; i++) await cell.toolCall({ requestId: "r", tool: "read_file", args: {} }, signal);
      await cell.toolList(signal);
      await cell.toolRegister(spec("one"), signal);
    } finally {
      add.mockRestore();
    }
    expect(seen).toContain(call);
    expect([...seen].reduce((n, s) => n + getEventListeners(s, "abort").length, 0)).toBe(0);
  });

  it("refuses the wait tool like the tools of execute, before the gateway is asked", async () => {
    const { cell, gw } = broker();
    for (const tool of ["wait", "execute", "execute_status"]) await expect(cell.toolCall({ requestId: "r", tool, args: {} }, signal)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(gw.seen).toEqual([]);
  });
});
